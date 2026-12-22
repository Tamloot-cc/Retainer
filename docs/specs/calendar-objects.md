# Objects on the Calendar page

Status: **built** December 22, 2026.

An appointment, deadline or task can appear alongside synced meetings on the
workspace Calendar page. This is the second step of [member fields](member-field.md#12-what-this-unlocks-on-the-calendar).

## 1. Schema

Choose the mapping in Schema, or with `create_object` or `update_object` in a
schema change. The optional `calendar` object takes these field names:

| Property | Rule |
| --- | --- |
| `start` | Required, filterable date or date-time |
| `end` | Optional, same type as Start |
| `duration` | Instead of End, `{field, unit}` with a number field and unit `minutes` or `hours` |
| `entry` | Optional text field holding a Retainer calendar entry record ID |
| `blocks` | Optional member field or fixed member ID/email, see [blocking time](calendar-blocking.md) |
| `hide` | Optional `{field, values}`: a single select and the option values to hide |

Use `calendar: null` to clear the mapping. It applies immediately through the
schema engine, like other presentation settings. The engine stores universal
field IDs so renaming a field preserves the mapping. A referenced field
cannot be deleted or made incompatible until the mapping is changed or
cleared. It checks the final schema, including the options to hide. A select
provides a list of valid status values. Retainer never infers the mapping
from names. Visible entity and event objects can participate, other than the
protected synced calendar entry type itself.

## 2. Reading and display

Only live records with a Start appear. Event objects follow the current
activity rules of record lists. A timed record without a usable End or
positive Duration is a marker at its start, drawn with a minimum height.
Date-only starts are all-day markers, and a date End includes that day (the
exclusive boundary is capped at the last supported date). A date with Duration starts at midnight in the display zone and lasts that
elapsed time. A missing or backwards End falls back to the marker. Hidden
status values are matched exactly, and an empty status stays visible.

The existing calendar read accepts an optional `objectTimeZone` (IANA zone).
It returns `objectItems` with record ID, label, object ID and name, times,
and all-day dates when applicable. It selects records overlapping the range
using their configured fields. If the record's entry ID matches a visible
synced meeting in the same response, the meeting takes precedence. A meeting
on an unselected or private calendar cannot suppress a record. By default,
linked records are omitted when the response includes their meeting. With
`includeLinkedObjects: true`, they are returned with `linkedEntryId` identifying
the returned meeting, so the caller can deduplicate after applying layer visibility.
Requests for
busy-only or recorder details keep their existing scope. Jobs' calendar
grant includes the busy intervals of records without their details.

The Calendar page requests the overlays with `includeLinkedObjects: true` in
its display zone, including in key
mode and without a connected calendar. It shows configured records in Day,
Week, Month and Agenda in the object's colour, with its name as the source.
Opening one opens its existing record sheet. Each object label toggles its
layer in all four periods. Visibility defaults to on and is remembered in
this browser for the current person and workspace. The schema setting enables
or disables the layer for the workspace. Display choices do not change busy
intervals or free gaps. A linked record appears if its layer is enabled and
its linked synced meeting is hidden.

For objects with `calendar.blocks`, `assignedMembers` contains the current
assigned member IDs, including when the record has no usable length or a
linked meeting decides its time. Within an enabled layer, the page shows a
record when this list is empty or includes the signed-in person or an added
teammate. Objects without `blocks` omit `assignedMembers` and show all records. Key mode shows all
records regardless of assignment. These rules also apply without synced
calendars.
Agents can read the same display through MCP, REST, SDK and CLI. For example,
`retainer calendar --file calendar.json` takes a JSON file with `from`, `to`,
and `objectTimeZone` (optionally `includeLinkedObjects`), just as `get_calendar` does. The existing
`schema-changes propose` command takes the same mapping as MCP and REST.

## 3. Boundary

[Records that block time](calendar-blocking.md) adds whose time a
configured object blocks to the same setting. Busy calculations use the workspace's
time zone; display uses the requested zone.
