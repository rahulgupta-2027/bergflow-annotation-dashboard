# BergFlow Annotation Dashboard

A small Render-ready annotation workspace with randomized task assignment, per-task locking, CSV import, and optional Google Sheets webhook sync.

## Features
- Agent name-based session
- Random task assignment
- SQLite transaction protects against assigning the same task to two agents
- Annotation and comment submission
- CSV dataset import (duplicate task IDs are skipped)
- Live task counts
- Persistent SQLite database on a Render disk

## Deploy on Render
1. Push this repository to GitHub.
2. In Render choose **New + → Blueprint** and connect this repository.
3. Review the service and create it. The blueprint creates a web service and a 1 GB persistent disk.
4. Open the service URL after deployment.
5. In the Render Environment tab, copy the generated `ADMIN_KEY` value and enter it in Supervisor Tools.
6. Import a UTF-8 CSV file with a header row.

> Persistent disks require a paid Render service plan. The included blueprint uses the Starter plan so SQLite data persists across deploys/restarts.

## CSV format
Use one row per task. Include a unique `id`, `task_id`, `item_id` or `record_id` column if possible. All columns are displayed in the task card. Without an ID column, a random ID is generated on import.

## Google Sheets sync
The spreadsheet being publicly viewable does not grant write access. To write submissions to Google Sheets, deploy a Google Apps Script web app that accepts a POST request and appends the received JSON to the target sheet, then set its URL as the Render environment variable `SHEETS_WEBHOOK_URL`.

Expected POST body:
```json
{ "taskId": "123", "agent": "Agent Name", "annotation": { "decision": "Accept", "comment": "" }, "submittedAt": "ISO timestamp" }
```

If no webhook URL is configured, annotations are stored in the dashboard database but are not sent to Sheets.

## Important
This is an MVP foundation. Agent names are not authenticated identities; use it on a trusted internal network or add company SSO/password controls before production rollout. For stronger multi-instance concurrency, move the task store to PostgreSQL.
