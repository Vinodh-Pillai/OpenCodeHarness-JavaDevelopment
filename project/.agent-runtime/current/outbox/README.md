# Runtime Outbox

PostgreSQL is the runtime source of truth. Runtime tools post events to the backend `/runtime/outbox` endpoint with `write_mode: async`, and the backend persists them in `runtime_outbox_events`.

This directory is retained only as a legacy marker for older local mirrors. New runtime events must not be written here, pushed from here, or archived from here.

Use `/cf-runtime-push` only to report PostgreSQL-native runtime status. It does not read local outbox files because no file-backed outbox is used.
