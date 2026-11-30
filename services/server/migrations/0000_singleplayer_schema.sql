CREATE TABLE IF NOT EXISTS "accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"auth_kind" text NOT NULL,
	"label" text NOT NULL,
	"email" text,
	"external_account_id" text,
	"credentials" jsonb NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS "conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"default_account_id" text REFERENCES "accounts"("id") ON DELETE SET NULL,
	"default_model" text,
	"metadata" jsonb NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS "conversation_items" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL REFERENCES "conversations"("id") ON DELETE CASCADE,
	"seq" integer NOT NULL,
	"type" text NOT NULL,
	"provider" text,
	"account_id" text,
	"model" text,
	"payload" jsonb NOT NULL,
	"created_at" bigint NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "conversation_items_conv_seq_idx"
	ON "conversation_items" ("conversation_id", "seq");
