import { accountProfiles } from "./account-profile/models.ts"
import { apiTokens } from "./api-token/models.ts"
import { organizationMemberships } from "./organization-membership/models.ts"
import { organizations } from "./organization/models.ts"
import { entityRelations } from "./relations.ts"
import { sessions } from "./session/models.ts"
import { spaces } from "./space/models.ts"
import { threadItems } from "./thread-item/models.ts"
import { threads } from "./thread/models.ts"
import { users } from "./user/models.ts"

const entityTables = {
	organizations,
	users,
	organizationMemberships,
	sessions,
	apiTokens,
	spaces,
	threads,
	threadItems,
	accountProfiles
}

const databaseSchema = {
	...entityTables,
	...entityRelations
}

export { databaseSchema, entityTables }
export { accountProfiles } from "./account-profile/models.ts"
export { apiTokens } from "./api-token/models.ts"
export { organizationMemberships } from "./organization-membership/models.ts"
export { organizations } from "./organization/models.ts"
export { entityRelations } from "./relations.ts"
export { sessions } from "./session/models.ts"
export { spaces } from "./space/models.ts"
export { threadItems } from "./thread-item/models.ts"
export { threads } from "./thread/models.ts"
export { users } from "./user/models.ts"
