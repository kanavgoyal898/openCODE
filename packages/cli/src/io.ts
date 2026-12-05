/** Where the CLI reads and writes; injectable so commands are testable without a terminal. */
export interface Io {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  /** Interactive terminal (enables color, confirmations and the editor). */
  isTTY: boolean;
  /** Terminal width, when known; tables shorten titles to fit it. */
  columns?: number;
  /** Ask a yes/no question (only called when `isTTY`). */
  confirm(question: string): Promise<boolean>;
  /** Open `$EDITOR` on `text`; returns the edited text. */
  edit(text: string, fileName: string): Promise<string>;
}
