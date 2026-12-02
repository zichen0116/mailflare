import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-failed-resend-"));
after(() => rmSync(directory, { recursive: true, force: true }));
const mocks = new Map([
	["@/lib/auth/cookies", `export async function getCurrentUser() { return globalThis.__resendUser; }`],
	["@/lib/cloudflare", `export function getEnv() { return globalThis.__resendEnv; } export async function getEnvAsync() { return globalThis.__resendEnv; }`],
	["@/lib/email/sender", `export async function getAuthorizedSenderAddress() { return { fromAddr: 'me@one.test', mailboxId: 'box' }; }`],
	["@/lib/mailboxes/domain-addresses", `export async function getMailboxDomainAddresses() { return ['me@one.test']; }`],
	["@/lib/email/outbound-provider", `
		export async function getOutboundProviderConfig() { return { provider: 'resend' }; }
		export async function sendThroughProvider(...args) { return globalThis.__resendProvider(...args); }
	`],
	["@/lib/email/cloud-attachment-utils", `export async function prepareOutboundAttachments(env, provider, attachments, input) { return { ...input, attachments }; }`],
	["@/lib/email/webhooks", `export async function dispatchWebhooks() {}`],
	["@/lib/mailboxes/audit", `export async function createAuditLog() {}`],
	["@/lib/deliverability/suppression", `
		export async function assertNoSuppressedRecipients() {}
		export async function dropSuppressedRecipients(env, from, recipients) { return { ...recipients, dropped: [] }; }
	`],
]);
await build({
	stdin: { contents: `
		export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
		export { applyMigrations } from "./server/runtime/migrate.ts";
		export { getDb, schema } from "./src/db/index.ts";
		export { getMessageThreadForUser } from "./src/lib/email/thread-view.ts";
		export { resendFailedMessage } from "./src/lib/email/send.ts";
		export { POST as resend } from "./src/app/api/messages/[messageId]/resend/route.ts";
		export { POST as sendNow } from "./src/app/api/messages/[messageId]/send-now/route.ts";
	`, resolveDir: root, sourcefile: "entry.ts" },
	outfile: join(directory, "entry.mjs"), bundle: true, platform: "node", format: "esm", target: "node24",
	tsconfig: join(root, "tsconfig.json"), packages: "external", logLevel: "silent",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	plugins: [{ name: "resend-mocks", setup(builder) {
		builder.onResolve({ filter: /.*/ }, args => mocks.has(args.path) ? { path: args.path, namespace: "mock" } : undefined);
		builder.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents: mocks.get(args.path), loader: "js" }));
	} }],
});
const { SqliteDatabase, applyMigrations, getDb, schema, getMessageThreadForUser, resendFailedMessage, resend, sendNow } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

async function setup(t, status = "failed") {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.pragma("foreign_keys = OFF");
	const env = { DB: database };
	const db = getDb(env);
	await db.insert(schema.users).values({ id: "u", email: "me@one.test", passwordHash: "h", name: "Me", role: "admin" });
	await db.insert(schema.mailboxes).values({ id: "box", userId: "u", domainId: "d", localPart: "me", address: "me@one.test" });
	await db.insert(schema.messages).values({ id: "msg", userId: "u", mailboxId: "box", direction: "outbound", fromAddr: "me@one.test", toAddr: "you@ext.test", subject: "subject", status, threadId: "thread", textBody: "body", read: true });
	await db.insert(schema.outboundJobs).values({ id: "job", userId: "u", messageId: "msg", status: "failed", error: "Provider rejected", payload: JSON.stringify({ userId: "u", mailboxId: "box", from: "me@one.test", to: ["you@ext.test"], subject: "subject", text: "body", threadId: "thread" }), createdAt: new Date(2000), updatedAt: new Date(2000) });
	globalThis.__resendEnv = env;
	globalThis.__resendUser = { id: "u", role: "admin" };
	globalThis.__resendProvider = async () => ({ messageId: "<delivered@one.test>" });
	return { env, db, database };
}
const context = (messageId = "msg") => ({ params: Promise.resolve({ messageId }) });
const request = () => new Request("https://mail.example/api/messages/msg/resend", { method: "POST" });

test("thread payload carries only the latest failed job error, and clears it on non-failed messages", async t => {
	const { env, db, database } = await setup(t);
	await db.insert(schema.outboundJobs).values({ id: "old", userId: "u", messageId: "msg", status: "failed", error: "Old error", payload: "{}", createdAt: new Date(1000), updatedAt: new Date(1000) });
	let thread = await getMessageThreadForUser(env, globalThis.__resendUser, "msg");
	assert.equal(thread.messages[0].sendError, "Provider rejected");
	assert.equal("rawR2Key" in thread.messages[0], false);
	database.db.exec("UPDATE messages SET status = 'sent' WHERE id = 'msg'");
	thread = await getMessageThreadForUser(env, globalThis.__resendUser, "msg");
	assert.equal(thread.messages[0].sendError, null);
});

test("two concurrent resends claim once, deliver once and finish sent", async t => {
	const { env, database } = await setup(t);
	let calls = 0;
	let release;
	const blocked = new Promise(resolve => { release = resolve; });
	globalThis.__resendProvider = async () => { calls++; await blocked; return { messageId: "<delivered@one.test>" }; };
	const attempts = [resendFailedMessage(env, "msg"), resendFailedMessage(env, "msg")];
	// Both attempts must have reached either the claim or provider before delivery finishes.
	for (let turn = 0; turn < 20 && calls === 0; turn++) await new Promise(resolve => setImmediate(resolve));
	assert.equal(calls, 1);
	release();
	assert.deepEqual((await Promise.all(attempts)).sort(), [false, true]);
	assert.equal(calls, 1);
	assert.equal(database.db.prepare("SELECT status FROM messages WHERE id = 'msg'").get().status, "sent");
	assert.deepEqual(database.db.prepare("SELECT status, error FROM outbound_jobs WHERE id = 'job'").get(), { status: "sent", error: null });
});

test("a rejected resend stays failed with the fresh error and logs the message id", async t => {
	const { database } = await setup(t);
	const logs = [];
	t.mock.method(console, "error", (...args) => logs.push(args));
	globalThis.__resendProvider = async () => { throw new Error("Fresh rejection"); };
	const response = await resend(request(), context());
	assert.equal(response.status, 500);
	assert.equal((await response.json()).error, "Fresh rejection");
	assert.deepEqual(database.db.prepare("SELECT status, error FROM outbound_jobs WHERE id = 'job'").get(), { status: "failed", error: "Fresh rejection" });
	assert.equal(database.db.prepare("SELECT status FROM messages WHERE id = 'msg'").get().status, "failed");
	assert.ok(logs.some(args => args[1]?.messageId === "msg" && args[1]?.error === "Fresh rejection"));
});

for (const status of ["sent", "queued", "draft", "received"]) {
	test(`resend rejects a ${status} message with 409`, async t => {
		const { env } = await setup(t, status);
		assert.equal(await resendFailedMessage(env, "msg"), false);
		assert.equal((await resend(request(), context())).status, 409);
	});
}

test("send-now still rejects a failed message with 409", async t => {
	await setup(t);
	assert.equal((await sendNow(request(), context())).status, 409);
});

for (const state of ["sending", "sent", "gone"]) {
	test(`resend returns 409 when the job is ${state}`, async t => {
		const { database } = await setup(t);
		if (state === "gone") database.db.exec("DELETE FROM outbound_jobs");
		else database.db.prepare("UPDATE outbound_jobs SET status = ?").run(state);
		assert.equal((await resend(request(), context())).status, 409);
	});
}

test("resend enforces authentication and mailbox access", async t => {
	await setup(t);
	globalThis.__resendUser = null;
	assert.equal((await resend(request(), context())).status, 401);
	globalThis.__resendUser = { id: "stranger", role: "user" };
	assert.equal((await resend(request(), context())).status, 404);
	globalThis.__resendUser = { id: "u", role: "admin" };
	assert.equal((await resend(request(), context("missing"))).status, 404);
});


test("a reader without send permission gets 403", async t => {
	const { db, database } = await setup(t);
	await db.insert(schema.licenseSettings).values({ id: "default", instanceId: "instance", plan: "team", state: "active" });
	database.db.exec("UPDATE mailboxes SET type = 'shared' WHERE id = 'box'");
	await db.insert(schema.mailboxAccess).values({ id: "grant", mailboxId: "box", userId: "reader", permission: "read_only" });
	globalThis.__resendUser = { id: "reader", role: "user" };
	assert.equal((await resend(request(), context())).status, 403);
});

test("an attachment read failure does not leave a resend stuck sending", async t => {
	const { env, db, database } = await setup(t);
	await db.insert(schema.messageAttachments).values({ id: "att", messageId: "msg", filename: "a.pdf", contentType: "application/pdf", size: 3, r2Key: "attachment" });
	env.BUCKET = { get: async () => { throw new Error("R2 unavailable"); } };
	await assert.rejects(resendFailedMessage(env, "msg"), /R2 unavailable/);
	assert.equal(database.db.prepare("SELECT status FROM outbound_jobs WHERE id = 'job'").get().status, "failed");
});
