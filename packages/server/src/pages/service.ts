/**
 * Pages' public interface (docs/specs/pages-interface.md). Every client and
 * the public host call these operations, which own access, attribution,
 * versions, intake and restore.
 */
export type { PagesHost, PagesScope } from './access.js';
export { parseAnswers } from './answers.js';
export {
  openPage,
  openPreview,
  pageUnavailable,
  requirePreview,
  submitAnswers,
} from './intake.js';
export type { AuthorizeRecords } from './links.js';
export {
  createPageLink,
  getPageLink,
  issuePageLink,
  listPageLinks,
  revokePageLink,
  sharedPageLink,
} from './links.js';
export {
  createPage,
  deletePage,
  getPage,
  listPages,
  previewPage,
  publishedPages,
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
} from './submissions.js';
