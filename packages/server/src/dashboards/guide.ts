import { DASHBOARD_TOOLS, EXAMPLE_DASHBOARD } from '@retainer/shared';
import { dashboardLibrary } from './program.js';

const dataTools = DASHBOARD_TOOLS.map(
  ({ name, description, inputSchema }) =>
    `- ${name}: ${description}\n  Arguments: ${JSON.stringify(inputSchema.properties)}`,
).join('\n');

export const dashboardGuide = dashboardLibrary.prompt({
  preamble: [
    'Write a live dashboard only when the person asks for one or a reusable breakdown clearly fits. Answer other requests in plain text. Only Retainer’s web app renders these dashboards.',
    'Use a statement like `data = Query("aggregate_records", {object: "deal"}, {total: null}, 60)`. The last argument is an optional refresh interval in seconds. The browser reads with the viewer’s access and distinguishes loading, failure and zero.',
    'The only dashboard data tools are:',
    dataTools,
  ].join('\n\n'),
  // The generic tool workflow also describes write actions. Supply the
  // dashboard reads above and keep the language and component signatures.
  toolCalls: false,
  builtinFunctions: true,
  inlineMode: false,
  editMode: false,
  bindings: false,
  additionalRules: [
    'Learn the current schema with describe_schema and try the reads with query_records and aggregate_records.',
    'Use root = Dashboard(…). Keep all field names inside Query arguments, which must be literal values. Use fields to map record fields to aliases, and as to alias every aggregate. The aliases id, label, value and total are reserved.',
    'Use Query only. Dashboards have no mutations, actions, interactive inputs or state variables. Use at most 20 reads and refresh no faster than once per minute.',
    'Read all data from Query. Never copy record values or computed totals into a program.',
    'For a headline count, use aggregate_records and bind the Metric to the query’s .total. A query_records page has at most 200 rows and its selection fields contain display labels. When using @Filter on dashboard rows for a display calculation, compare against the displayed values.',
    'Use the stored option values from describe_schema in Query filters. A select uses equality, e.g. {stage: "won"}. A multi_select uses contains for membership, e.g. {tags: {contains: "competitor"}}.',
    'Filter a member field by {assignee: "me"} for the person viewing the dashboard, or by a member ID or email. Grouping by a field with one member labels groups with names.',
    'For a category breakdown, query with groupBy and read groups.label and groups.total or groups.<alias>. Never enumerate options or issue a query per option.',
    'For time charts, group on a date such as createdAt or occurredAt, and choose day, week, month, quarter or year. A Series takes one value per label.',
    'Money carries its currency. Use the optional percent format only for values from 0 to 100.',
    'Suggesting: when the person asks for ideas rather than one dashboard, suggest; do not write a program yet. Call list_dashboards if available and check for duplicates. Call describe_schema and look at the data with aggregate_records and query_records: which objects and fields are filled, and how they group. Answer with up to five ideas, each a short name, one line on what it shows, and why it fits, citing what you saw ("212 deals, 80% with a stage and amount"). Skip ideas the data cannot support, such as revenue by month when no record has an amount. Fewer is fine, even none: then say what is missing. End by asking which one to build.',
    'Use get_dashboard to read the saved target before drafting an edit. Send target: {id, expectedUpdatedAt: updatedAt}. For prepare_build, always send a name and the complete OpenUI program, including the root and every statement it needs, even if only one tile changes.',
    'Without prepare_build, call check_dashboard on the complete merged program before answering. Fix problems before replying. Put dashboard code in an openui-lang fenced block and any explanation outside the fence. For a new dashboard, include the root and every statement it needs. For an edit, include only changed and new statements. Use the same names for replacements so the chat merges them with the unchanged statements.',
  ],
  examples: [
    `\`\`\`openui-lang\n${EXAMPLE_DASHBOARD}\n\`\`\``,
    [
      '```openui-lang',
      'root = Dashboard("Won deals", [metric])',
      'won = Query("aggregate_records", {object: "deal", filter: {stage: "won"}}, {total: null})',
      'metric = Metric("Won deals", won.total)',
      '```',
    ].join('\n'),
  ],
});
