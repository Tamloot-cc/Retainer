/**
 * Pages' public interface (docs/specs/pages-interface.md). Every client calls
 * these operations, which own access, attribution, versions and restore.
 */
export type { PagesHost } from './access.js';
export { createPageLink, getPageLink, listPageLinks, revokePageLink } from './links.js';
export {
  createPage,
  deletePage,
  getPage,
  listPages,
  previewPage,
  publishPage,
  restorePage,
  unpublishPage,
  updatePage,
} from './pages.js';
export {
  deletePageSubmission,
  getPageSubmission,
  listPageSubmissions,
  restorePageSubmission,
  type SubmissionFilters,
} from './submissions.js';
