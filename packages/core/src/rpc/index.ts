// Entry point for `@opencode/core/rpc`: protocol + client only, with NO native or DB imports, so
// the VS Code extension can bundle it. A test enforces this.
export * from './protocol.js';
export * from './client.js';
