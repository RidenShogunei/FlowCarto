import type { CliInspection, CliModelCatalog } from "./codexCli";
import type { CliProvider } from "./cliProviders";
import type { ModelProgress } from "./modelProgress";

export type AnalysisBackend = "api" | "cli";

export interface ModelSettingsDraft {
  address: string;
  model: string;
  key: string;
  removeKey: boolean;
}

export interface CliSettingsDraft {
  provider?: CliProvider;
  path: string;
  model: string;
}

export type CliCandidate = CliInspection & { detected: boolean };

export type ModelSettingsMessage =
  | { type: "modelSettingsReady" | "modelSettingsCancel" }
  | { type: "modelSettingsApply"; action: "save" | "test"; request: number; draft: ModelSettingsDraft }
  | { type: "cliSettingsApply"; action: "save" | "test"; request: number; draft: CliSettingsDraft }
  | { type: "cliSettingsDiscover"; request: number; path?: string; provider?: CliProvider }
  | { type: "cliSettingsListModels"; request: number; path: string; provider: CliProvider }
  | { type: "cliSettingsBrowse"; request: number; provider?: CliProvider }
  | { type: "pythonSettingsSave"; request: number; path: string };

export type ModelSettingsReply =
  | {
      type: "modelSettingsState";
      backend: AnalysisBackend;
      address: string;
      model: string;
      hasKey: boolean;
      cliPath: string;
      cliModel: string;
      cliProvider?: CliProvider;
      trusted: boolean;
      pythonPath: string;
      keyStorage?: "windows" | "session";
      warning?: string;
    }
  | { type: "modelSettingsProgress"; request: number; progress: ModelProgress }
  | {
      type: "modelSettingsResult";
      request: number;
      ok: boolean;
      message: string;
      progress?: ModelProgress;
      cliModelRejected?: boolean;
    }
  | { type: "cliSettingsCandidates"; request: number; trusted: boolean; candidates: CliCandidate[] }
  | ({ type: "cliSettingsModels"; request: number } & CliModelCatalog)
  | { type: "cliSettingsBrowsed"; request: number; path?: string; provider?: CliProvider }
  | { type: "pythonSettingsResult"; request: number; ok: boolean; message: string; path?: string };
