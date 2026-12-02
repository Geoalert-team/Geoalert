# BFP processes fire and flood reports; DRRMO assists: design

Date: 2026-12-02. Changes the roles in `2026-10-25-report-driven-fire-hazards-design.md`
and `2026-10-26-fire-resolving` (BFP read-only on reports, DRRMO decides all).

## Why

The panel's revision:

- **BFP (Bureau of Fire Protection)**: has the authority to submit reports and is
  responsible for processing incident reports involving fires and floods.
- **DRRMO**: provides assistance and support in handling reported incidents.

Decided with the user, in this order on the same day:

1. Change the system and the manuscript together.
2. The BFP may **file** a report of any type, landslides included (its authority to
   submit reports); it **processes** fires and floods only.
3. The BFP opens **Reports & Analytics** and **Trend Analysis**.
4. On fires and floods the DRRMO **only assists**: it follows them and gives the second
   approval on an Extreme alert, but does not decide, close or withdraw them. It
   keeps **landslides**, which the panel did not give to the BFP. (First built with
   the DRRMO as a backup approver on fires and floods; replaced by this.)

## Who does what

| | Barangay personnel | BFP personnel | DRRMO officer / admin |
|---|---|---|---|
| File a report | any type, own barangay | any type, any barangay | (not on their dashboard) |
| See reports | their own | every fire and flood report, and their own | every report |
| Validate and push, attach, reject | | fire and flood | every other type |
| Close a live hazard | | fire (BFP figures), flood | every other type |
| Withdraw one published in error | | fire and flood | every other type |
| Second approval of an Extreme alert (approve or refuse) | | | every type: the DRRMO's support |
| Alerts received | their barangay | fire and flood, city-wide | every alert |
| History | | fire and flood records, figures, export | everything, plus imports |
| Reports & Analytics, Trend Analysis | | yes | yes |

## Rules

- One list of the BFP's types, `BFP_HAZARDS = ('fire', 'flood')`, in
  `backend/utils/permissions.py`, with `handles(user, hazard_type)`: BFP personnel for
  those two types, DRRMO officers and admins for every other. Every view that decides,
  closes or withdraws asks it about the report or zone in hand, and refuses with
  `refused_text()`. Reading stays open to the DRRMO. The website keeps the same rule in
  `frontend/src/utils/roles.js`.
- Refusing a held Extreme alert goes through the withdraw endpoint, so a DRRMO officer
  may withdraw a fire or flood zone while it is `Awaiting_Approval`, and only then.
- A BFP account has no assigned barangay, so it picks the barangay on the form, as
  an unassigned barangay account already does.
- `ReportQueue` lists a report without its decision buttons when `canDecide` says the
  account doesn't decide it, with `otherNote` saying who does: a landslide the BFP
  filed, or any fire or flood on the DRRMO dashboard.
- A new fire or flood report notifies every BFP account except the one who filed it.
- An Extreme (Red) level still waits for a second officer, always a DRRMO officer or
  admin (`approvers_for` unchanged).
- Reports & Analytics and Trend Analysis use `IsAnalyticsViewer` (DRRMO, admin, BFP).

## Website

- The DRRMO dashboard's report queue moved to `pages/Dashboard/ReportQueue.jsx`; both
  dashboards use it.
- The barangay dashboard's report form moved to `pages/Dashboard/IncidentReportForm.jsx`.
  The BFP dashboard opens it with every hazard type, a barangay picker, and BFP ranks
  and offices.
- `ActiveZonesCard` takes `types` instead of `fireOnly`, and shows Resolve and Withdraw
  only on the zones the account processes. The map's hazard panel does the same and
  keeps the DRRMO's delivery receipts on every zone.
- History: the BFP sees fire and flood records (`?types=Fire,Flood` on the list).

## Not changed

- Imports of the BFP fire log and the flood and landslide log stay with the DRRMO.
- No database migration: the roles and their names are as they were.
