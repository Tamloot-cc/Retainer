-- Custom privilege migration, scaffolded through drizzle-kit generate --custom.
GRANT SELECT, INSERT, UPDATE, DELETE ON "whatsapp_number_chats", "whatsapp_number_messages" TO retainer_app;
