import { selectedFiles } from "./agentSources";
import type { BusinessChanges } from "./businessChanges";
import { sourceLanguage } from "./liveArchitecture";
import type { ModelScopeSelection } from "./model";
import type { Revision } from "./session";

export type LiveDecision = {
  enabled: boolean;
  paused?: boolean;
  reason?: string;
  pending?: boolean;
  last?: string;
  previousTasks?: number;
  sameSource?: boolean;
};

/** Only settled, in-scope revisions may start a model job. The workbench
 * calls sync on each publication, including index completion and navigation. */
export class LiveBusiness {
  // A configured provider is not consent to send a new workspace.
  enabled = false;
  last?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private candidate?: Revision;
  private reason?: string;
  private since?: number;
  private checked?: Revision;
  private hasCode = false;

  constructor(
    private delay: number,
    private start: (revision: Revision, reason: string) => void,
  ) {}

  view(): LiveDecision {
    return { enabled: this.enabled, pending: !!this.timer, reason: this.reason, last: this.last };
  }

  clear(reset = true) {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.reason = undefined;
    this.candidate = undefined;
    if (reset) {
      this.since = undefined;
      this.checked = undefined;
    }
  }

  sync(
    revision: Revision | undefined,
    selection: ModelScopeSelection,
    active: boolean,
    reading: boolean,
    changes?: BusinessChanges,
    newScope = false,
    resume = false,
    previousTasks = 0,
  ) {
    if (!active || !this.enabled || !revision) {
      this.clear();
      return;
    }
    if (reading || !revision.indexes?.http || revision.indexing?.size) {
      this.clear(false);
      return;
    }
    if (!resume && changes && changes.impact?.mode !== "overview") {
      this.clear();
      return;
    }
    if (this.candidate === revision) return;
    if (this.checked !== revision) {
      this.checked = revision;
      const selected = selectedFiles(revision, selection.scope, selection.paths);
      this.hasCode = [...selected].some((file) => {
        if (!sourceLanguage(file)) return false;
        const index = revision.indexes?.[file.endsWith(".py") ? "python" : "script"];
        if (!index || index.failed || index.issues.some((e) => !e.file || e.file === file)) return false;
        // Ignore empty package scaffolding, comments and single-line docstrings.
        return revision.files[file]
          .split(/\r?\n/)
          .some((line) => line.trim() && !/^\s*(?:#|\/\/|"""[^"]*"""\s*$|'''[^']*'''\s*$)/.test(line));
      });
    }
    if (!this.hasCode) {
      this.clear(false);
      this.since = undefined;
      return;
    }
    this.clear(false);
    const reason = resume
      ? "继续核对未完成的业务任务"
      : newScope
        ? "分析范围已调整"
        : (changes?.impact?.reason ?? (previousTasks ? "按当前源码核对已有业务图" : "首次识别到范围内的源码"));
    this.reason = reason;
    this.candidate = revision;
    this.since ??= Date.now();
    const quiet = changes ? 2 * this.delay : this.delay;
    const wait = Math.max(0, Math.min(quiet, this.since + quiet * 4 - Date.now()));
    this.timer = setTimeout(() => {
      if (this.candidate !== revision || !this.enabled) return;
      this.clear();
      this.start(revision, reason);
    }, wait);
  }
}
