import { sql } from "kysely";
import type { Migration } from "kysely/migration";

/** 为聊天与插话高频热路径补齐表达式索引和部分索引，避免长团全表 JSON 扫描。 */
export const chatIndexesMigration: Migration = {
  async up(db) {
    await sql`CREATE INDEX IF NOT EXISTS chat_messages_status_queued
      ON chat_messages(sequence)
      WHERE json_extract(data,'$.status') = 'queued'`.execute(db);
    await sql`CREATE INDEX IF NOT EXISTS chat_messages_pending_agent
      ON chat_messages(sequence)
      WHERE json_extract(data,'$.pendingAgent') = 1`.execute(db);
    await sql`CREATE INDEX IF NOT EXISTS chat_messages_input_batch_prepared
      ON chat_messages(sequence)
      WHERE json_extract(data,'$.inputBatch.state') = 'prepared'`.execute(db);
    await sql`CREATE INDEX IF NOT EXISTS chat_messages_post_key
      ON chat_messages(json_extract(data,'$.postKey'))
      WHERE json_extract(data,'$.postKey') IS NOT NULL`.execute(db);
    await sql`CREATE INDEX IF NOT EXISTS chat_messages_card_type
      ON chat_messages(json_extract(data,'$.card.type'))
      WHERE json_extract(data,'$.card.type') IS NOT NULL`.execute(db);
    await sql`CREATE INDEX IF NOT EXISTS chat_messages_kind_sender_seq
      ON chat_messages(json_extract(data,'$.kind'), json_extract(data,'$.senderId'), sequence)`.execute(
      db,
    );
    await sql`CREATE INDEX IF NOT EXISTS steering_requests_state_seq
      ON steering_requests(state, sequence)`.execute(db);
    await sql`CREATE INDEX IF NOT EXISTS steering_requests_run_state
      ON steering_requests(run_id, state)`.execute(db);
    await sql`CREATE INDEX IF NOT EXISTS steering_batches_received
      ON steering_batches(received)`.execute(db);
  },
  async down(db) {
    await sql`DROP INDEX IF EXISTS steering_batches_received`.execute(db);
    await sql`DROP INDEX IF EXISTS steering_requests_run_state`.execute(db);
    await sql`DROP INDEX IF EXISTS steering_requests_state_seq`.execute(db);
    await sql`DROP INDEX IF EXISTS chat_messages_kind_sender_seq`.execute(db);
    await sql`DROP INDEX IF EXISTS chat_messages_card_type`.execute(db);
    await sql`DROP INDEX IF EXISTS chat_messages_post_key`.execute(db);
    await sql`DROP INDEX IF EXISTS chat_messages_input_batch_prepared`.execute(db);
    await sql`DROP INDEX IF EXISTS chat_messages_pending_agent`.execute(db);
    await sql`DROP INDEX IF EXISTS chat_messages_status_queued`.execute(db);
  },
};
