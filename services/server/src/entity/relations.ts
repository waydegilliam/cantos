import { relations } from "drizzle-orm"

import { accountProfiles } from "./account-profile/models.ts"
import { apiTokens } from "./api-token/models.ts"
import { organizationMemberships } from "./organization-membership/models.ts"
import { organizations } from "./organization/models.ts"
import { sessions } from "./session/models.ts"
import { spaces } from "./space/models.ts"
import { threadItems } from "./thread-item/models.ts"
import { threads } from "./thread/models.ts"
import { users } from "./user/models.ts"

const organizationsRelations = relations(organizations, ({ many }) => ({
	memberships: many(organizationMemberships),
	sessions: many(sessions),
	apiTokens: many(apiTokens),
	spaces: many(spaces),
	threads: many(threads),
	accountProfiles: many(accountProfiles)
}))

const usersRelations = relations(users, ({ many }) => ({
	memberships: many(organizationMemberships),
	sessions: many(sessions),
	apiTokens: many(apiTokens),
	spaces: many(spaces),
	threads: many(threads),
	accountProfiles: many(accountProfiles)
}))

const organizationMembershipsRelations = relations(organizationMemberships, ({ one }) => ({
	organization: one(organizations, {
		fields: [organizationMemberships.organizationId],
		references: [organizations.id]
	}),
	user: one(users, { fields: [organizationMemberships.userId], references: [users.id] })
}))

const sessionsRelations = relations(sessions, ({ one }) => ({
	organization: one(organizations, { fields: [sessions.organizationId], references: [organizations.id] }),
	user: one(users, { fields: [sessions.userId], references: [users.id] })
}))

const apiTokensRelations = relations(apiTokens, ({ one }) => ({
	organization: one(organizations, { fields: [apiTokens.organizationId], references: [organizations.id] }),
	user: one(users, { fields: [apiTokens.userId], references: [users.id] })
}))

const spacesRelations = relations(spaces, ({ one, many }) => ({
	organization: one(organizations, { fields: [spaces.organizationId], references: [organizations.id] }),
	createdBy: one(users, { fields: [spaces.createdByUserId], references: [users.id] }),
	threads: many(threads)
}))

const threadsRelations = relations(threads, ({ one, many }) => ({
	organization: one(organizations, { fields: [threads.organizationId], references: [organizations.id] }),
	space: one(spaces, { fields: [threads.spaceId], references: [spaces.id] }),
	createdBy: one(users, { fields: [threads.createdByUserId], references: [users.id] }),
	items: many(threadItems)
}))

const threadItemsRelations = relations(threadItems, ({ one }) => ({
	organization: one(organizations, { fields: [threadItems.organizationId], references: [organizations.id] }),
	thread: one(threads, { fields: [threadItems.threadId], references: [threads.id] })
}))

const accountProfilesRelations = relations(accountProfiles, ({ one }) => ({
	organization: one(organizations, { fields: [accountProfiles.organizationId], references: [organizations.id] }),
	owner: one(users, { fields: [accountProfiles.ownerUserId], references: [users.id] })
}))

const entityRelations = {
	organizationsRelations,
	usersRelations,
	organizationMembershipsRelations,
	sessionsRelations,
	apiTokensRelations,
	spacesRelations,
	threadsRelations,
	threadItemsRelations,
	accountProfilesRelations
}

export { entityRelations }
