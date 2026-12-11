# SecureFDR Agentic Workflow — Code Relay 5.0

Five specialist agents review an authorized FDR: Context & Memory, Document Intelligence, Verification, Compliance, and Lifecycle & Reporting. The workflow reads PostgreSQL FDR/document data and deterministic compliance rules, records each step, retries transient database failures once, and creates an auditable recommendation.

Officer/Admin approval or rejection with a mandatory note is required to accept the recommendation. This decision only records the officer's choice. It does not execute bank verification, FDR verification, renewal, release, refund, transfer or another financial action. Institution users are restricted to their own FDRs. Bank authenticity is never inferred from attachment presence.

API: POST /api/agent/runs with { fdrId }; GET /api/agent/runs; POST /api/agent/runs/:id/approve with decision and note.
