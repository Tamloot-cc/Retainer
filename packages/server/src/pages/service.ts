/**
 * Pages' public interface (docs/specs/pages-agent-first.md). Every client and
 * the public host call these operations, which own access, attribution,
 * versions, intake and restore.
 */
export type { PagesHost, PagesScope } from './access.js';
export { parseAnswers } from './answers.js';
export { downloadPageFile } from './files.js';
export {
  openPage,
  openPageFile,
  openPreview,
  openPreviewFile,
  pageUnavailable,
  requirePreview,
  submitAnswers,
} from './intake.js';
export type { AuthorizeRecord } from './links.js';
export {
  issuePageLink,
  listPageLinks,
  sharedPageLink,
  sharePage,
  stopPageLink,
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
  usePageVersion,
} from './pages.js';
export {
  deletePageSubmission,
  getPageSubmission,
  listPageSubmissions,
  restorePageSubmission,
} from './submissions.js';
export { chatPage, lockPage } from './versions.js';
