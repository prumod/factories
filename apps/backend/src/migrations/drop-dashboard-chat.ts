// The drop is idempotent and runs at every startup. Remove it once every deployment has run it.
export const DROP_DASHBOARD_CHAT = "DROP TABLE IF EXISTS chat_messages, chat_session_bindings";
