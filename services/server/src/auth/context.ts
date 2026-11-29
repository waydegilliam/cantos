import { z } from "zod"

import { OrganizationRoleSchema } from "#/entity/organization-membership/models.ts"

/** Authenticated request identity scoped to a single organization and role. */
const AuthContextSchema = z.object({
	userId: z.number().int().positive(),
	organizationId: z.number().int().positive(),
	role: OrganizationRoleSchema
})
type AuthContext = z.infer<typeof AuthContextSchema>

interface ServerEnv {
	Variables: {
		auth: AuthContext
	}
}

const DEV_AUTH_CONTEXT: AuthContext = {
	userId: 1,
	organizationId: 1,
	role: "owner"
}

export { AuthContextSchema, DEV_AUTH_CONTEXT }
export type { AuthContext, ServerEnv }
