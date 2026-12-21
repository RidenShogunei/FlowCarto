import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { Analysis } from "./model";
import type { Files } from "./session";

type PythonIndex = Analysis & { parsedFiles: number };

interface Worker {
  executable: string;
  child: ChildProcessWithoutNullStreams;
  files: Files;
  received: number;
  stderr: string;
  idle?: ReturnType<typeof setTimeout>;
  pending?: {
    resolve: (index: PythonIndex) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  };
}

export class PythonArchitecture {
  private worker?: Worker;

  constructor(
    private readonly script: string,
    private readonly cwd: string,
  ) {}

  async index(executable: string, files: Files, reset: boolean) {
    if (this.worker && this.worker.executable !== executable) this.dispose();
    const worker = this.worker ?? this.start(executable);
    clearTimeout(worker.idle);
    const previous = reset ? {} : worker.files;
    const changed = Object.fromEntries(Object.entries(files).filter(([file, text]) => previous[file] !== text));
    const removed = Object.keys(previous).filter((file) => !Object.hasOwn(files, file));
    worker.received = 0;
    const result = await new Promise<PythonIndex>((resolve, reject) => {
      const timeout = setTimeout(
        () => this.stop(worker, new Error("本地架构分析超时。可重新扫描工作区。")),
        30_000,
      );
      worker.pending = { resolve, reject, timeout };
      worker.child.stdin.write(JSON.stringify({ reset, changed, removed }) + "\n", "utf8");
    });
    worker.files = files;
    worker.idle = setTimeout(() => this.stop(worker, new Error("本地架构分析已结束。")), 30_000);
    worker.idle.unref();
    return result;
  }

  private start(executable: string) {
    const child = spawn(executable, ["-I", this.script, "--architecture-server"], {
      cwd: this.cwd,
      windowsHide: true,
    });
    const worker: Worker = { executable, child, files: {}, received: 0, stderr: "" };
    this.worker = worker;
    child.stdout.on("data", (chunk: Buffer) => {
      worker.received += chunk.byteLength;
      if (worker.received > 32 * 1024 * 1024) this.stop(worker, new Error("本地架构索引超出容量。"));
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      const pending = worker.pending;
      if (!pending) return;
      try {
        const result = JSON.parse(line) as PythonIndex;
        clearTimeout(pending.timeout);
        worker.pending = undefined;
        pending.resolve(result);
      } catch {
        this.stop(worker, new Error("本地分析器返回了无法读取的结果。"));
      }
    });
    child.stdin.on("error", (error) => this.stop(worker, error));
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      worker.stderr = (worker.stderr + text).slice(-1000);
    });
    child.once("error", (error: NodeJS.ErrnoException) =>
      this.stop(
        worker,
        error.code === "ENOENT"
          ? new Error("找不到 Python。请安装 Python 3.11+，或在设置中填写 logicWorkbench.pythonPath。")
          : error,
      ),
    );
    child.once("close", () => this.stop(worker, new Error(worker.stderr.trim() || "本地架构分析已中断。")));
    return worker;
  }

  private stop(worker: Worker, error: Error) {
    if (this.worker !== worker) return;
    this.worker = undefined;
    clearTimeout(worker.idle);
    if (worker.pending) {
      clearTimeout(worker.pending.timeout);
      worker.pending.reject(error);
      worker.pending = undefined;
    }
    worker.child.kill();
  }

  dispose() {
    if (this.worker) this.stop(this.worker, new Error("本地架构分析已结束。"));
  }
}
