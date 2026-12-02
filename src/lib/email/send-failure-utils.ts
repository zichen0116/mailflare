import { getTableName, sql, type AnyColumn } from "drizzle-orm";
import { messages, outboundJobs } from "@/db/schema";

// A single-table Drizzle selection strips qualifiers from Column chunks. Keep
// explicit identifiers here so the inner job id cannot shadow the outer message id.
function qualified(column: AnyColumn) {
	return sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;
}

/** Correlated scalar lookup: no extra request per message, on every supported dialect. */
export const sendErrorSelection = sql<string | null>`case
	when ${qualified(messages.direction)} = 'outbound' and ${qualified(messages.status)} = 'failed' then (
		select ${qualified(outboundJobs.error)} from ${outboundJobs}
		where ${qualified(outboundJobs.messageId)} = ${qualified(messages.id)} and ${qualified(outboundJobs.status)} = 'failed'
		order by ${qualified(outboundJobs.updatedAt)} desc, ${qualified(outboundJobs.createdAt)} desc, ${qualified(outboundJobs.id)} desc
		limit 1
	) else null end`.as("send_error");
