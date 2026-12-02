"use client";

import { useRef, useState } from "react";
import { Alert, Button } from "@/design-system";
import { useLanguage } from "@/components/language-provider";
import { authFetch } from "@/lib/auth/client";
import { clearMessageDetailCache } from "@/lib/messages/detail-cache";
import type { Message } from "@/hooks/types";

/** Visible even when a failed message is collapsed. */
export function MessageSendFailure({ message }: { message: Pick<Message, "id" | "direction" | "status" | "sendError"> }) {
	const { t } = useLanguage();
	const busy = useRef(false);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	if (message.direction !== "outbound" || message.status !== "failed") return null;

	async function resend() {
		if (busy.current) return;
		busy.current = true;
		setSending(true);
		setError(null);
		try {
			const response = await authFetch(`/api/messages/${message.id}/resend`, { method: "POST" });
			if (!response.ok) {
				if (response.status === 500) {
					const result = await response.json() as { error?: string };
					setError(result.error ?? t("message.resendFailed"));
				} else {
					setError(t(response.status === 409 ? "message.resendUnavailable" : "message.resendFailed"));
				}
			}
		} catch {
			setError(t("message.resendFailed"));
		} finally {
			// Failure also refreshes: the provider may have stored a new error.
			clearMessageDetailCache();
			window.dispatchEvent(new Event("mailflare:messages-changed"));
			busy.current = false;
			setSending(false);
		}
	}

	return (
		<Alert tone="danger" className="mb-3" role="status">
			<div className="flex flex-wrap items-center gap-3">
				<div className="min-w-0 flex-1 break-words">
					<p className="font-semibold">{t("message.notSent")}</p>
					{(error ?? message.sendError) && <p>{error ?? message.sendError}</p>}
				</div>
				<Button type="button" size="sm" variant="outline" disabled={sending} onClick={() => void resend()}>
					{t(sending ? "message.resending" : "message.resend")}
				</Button>
			</div>
		</Alert>
	);
}
