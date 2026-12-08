import type { Context } from "hono"
import type { z } from "zod"

async function parseJsonBody<TOutput>(
	ctx: Context,
	schema: z.ZodType<TOutput>,
	fallback?: unknown
): Promise<{ ok: true; data: TOutput } | { ok: false; response: Response }> {
	const parsed = schema.safeParse(await ctx.req.json().catch(() => fallback))
	if (!parsed.success) {
		return { ok: false, response: ctx.json({ error: parsed.error.message }, 400) }
	}
	return { ok: true, data: parsed.data }
}

export { parseJsonBody }
