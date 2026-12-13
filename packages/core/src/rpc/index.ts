// Entry point for `@opencode/core/rpc`: protocol + client only, with NO native or DB imports, so
// any client can load it without native modules. A test enforces this.
export * from './protocol.js';
export * from './client.js';
export * from './drafts.js';
export * from './checks.js';
export * from './text.js';
export { opencodeHome, opencodePaths, type OpencodePaths } from '../paths.js';
export { VERSION_STRING as VERSION } from '../version.js';
