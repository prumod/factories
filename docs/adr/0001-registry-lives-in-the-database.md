# The registry lives in the database, not in the environment file

The list of repositories a factory deployment runs, and the GitHub accounts it may use, are stored in Postgres as Code host connections and registrations. An environment-file list needs a host edit and a restart that interrupts every running factory, and the owner cannot change it from the dashboard. The `installation-id` file is imported once as the first connection; after that the database is the source of truth, and a later change to the file has no effect.
