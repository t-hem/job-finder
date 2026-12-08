# Switchboard task intake

- [x] Submit the existing harness/model/prompt/MCP envelope to POST /tasks with the application's bearer credential. Keep the durable task ID in the corresponding stage session's external_id. DELETE /sessions/{taskId} uses the same application credential.
- [ ] Recover interrupted submissions with the original session key before starting more work.
- [ ] Rehearse one synthetic assembly stage in draft mode with a private MCP endpoint.

Switchboard owns worker selection, gating and PTYs. Job-finder owns stage creation, bridge authorization, résumé validation and completion. GET /task-receipts/{key} provides an application-scoped receipt for recovery without exposing the original launch envelope.
