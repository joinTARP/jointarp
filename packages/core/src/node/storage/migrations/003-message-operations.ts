import type { Migration } from "kysely/migration";

export const messageOperationsMigration: Migration = {
  async up(db) {
    await db.schema
      .createTable("chat_message_operations")
      .addColumn("operation_id", "text", (c) => c.primaryKey())
      .addColumn("message_id", "text", (c) => c.notNull())
      .addColumn("data", "text", (c) => c.notNull())
      .execute();
  },
  async down(db) {
    await db.schema.dropTable("chat_message_operations").execute();
  },
};
