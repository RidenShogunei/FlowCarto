import { useEffect, useRef, useState } from "react";
import { isTheme, themes, type Theme } from "../workbenchThemes";
import type { Send } from "./sourceControl";
import "./instruments.css";

const paths: Record<string, string> = {
  brand: "M2 6 9 3l6 2.5L22 2.5V18l-7 3-6-2.5L2 21.5Z M9 3v5M15 16v5 M6 15l6-5 6-2 M12 10l6 5",
  view: "M3 4h18v16H3z M3 9h18M9 9v11 M6 6.5h.5 M9 6.5h.5",
  entry: "M11 4h9v16h-9 M3 12h12 M10 7l5 5-5 5",
  file: "M5 3h9l5 5v13H5z M14 3v6h5 M8 13h8 M8 17h5",
  code: "M7 7l-5 5 5 5 M17 7l5 5-5 5 M14 4l-4 16",
  chip: "M5 5h14v14H5z M9 9h6v6H9z M9 2v3 M15 2v3 M9 19v3 M15 19v3 M2 9h3 M2 15h3 M19 9h3 M19 15h3",
  store: "M4 6a8 3.2 0 1 0 16 0 8 3.2 0 1 0-16 0 M4 6v12a8 3.2 0 0 0 16 0V6 M4 12a8 3.2 0 0 0 16 0",
  network: "M9 3h6v5H9z M3 16h6v5H3z M15 16h6v5h-6z M12 8v4 M6 16v-4h12v4",
  signal: "M6 10a6 6 0 0 1 12 0 M2 10a10 10 0 0 1 20 0 M12 8a2 2 0 1 0 0 4 2 2 0 1 0 0-4 M12 12v9 M8 21l4-8 4 8",
  box: "M12 2l9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10",
  grid: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  focus: "M3 9V3h6 M15 3h6v6 M3 15v6h6 M21 15v6h-6 M9 9h6v6H9z",
  arrow: "M5 12h14 M13 6l6 6-6 6",
  expand: "M5 5h5 M5 5v5 M5 5l6 6 M19 19h-5 M19 19v-5 M19 19l-5-5",
  branch: "M4 7h5q3 0 3 3v4q0 3 3 3h5 M15 7h5 M16 3l4 4-4 4 M16 13l4 4-4 4 M9 7h6",
  down: "M6 9l6 6 6-6",
  close: "M6 6l12 12 M6 18L18 6",
  check: "M4 12l5 5L20 6",
  return: "M4 9h11a5 5 0 0 1 0 10h-4 M10 3L4 9l6 6",
  config: "M3 7h4m4 0h10M3 17h10m4 0h4 M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M13 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
};
export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg
      className="pl-icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name] ?? paths.box} />
    </svg>
  );
}
export function applyTheme(value: unknown) {
  const root = document.documentElement,
    theme = isTheme(value) ? value : "glacier";
  root.dataset.workbenchTheme = theme;
  const [, a, b, c, bg] = themes[theme];
  [a, b, c, bg].forEach((color, i) => root.style.setProperty(["--a", "--b", "--c", "--base"][i], color));
  document.dispatchEvent(new Event("workbenchTheme"));
}
function current(): Theme {
  const value = typeof document !== "undefined" && document.documentElement.dataset.workbenchTheme;
  return isTheme(value) ? value : "glacier";
}
export function ThemePicker({ send }: { send: Send }) {
  const [choice, set] = useState(current);
  const panel = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const outside = (e: Event) => {
      if (panel.current && !panel.current.contains(e.target as Node)) panel.current.open = false;
    };
    const refresh = () => set(current());
    document.addEventListener("pointerdown", outside);
    document.addEventListener("workbenchTheme", refresh);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("workbenchTheme", refresh);
    };
  }, []);
  return (
    <details
      ref={panel}
      className="pl-theme"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          panel.current!.open = false;
        }
      }}
    >
      <summary title="切换主题" aria-label={"切换主题，当前" + themes[choice][0]}>
        <i />
        {themes[choice][0]}
        <Icon name="down" size={13} />
      </summary>
      <div>
        {Object.entries(themes).map(([key, [name, a, b, c]]) => (
          <button
            type="button"
            key={key}
            aria-pressed={choice === key}
            onClick={() => {
              applyTheme(key);
              send({ type: "workbenchTheme", theme: key });
              panel.current!.open = false;
              panel.current!.querySelector("summary")?.focus();
            }}
          >
            <i style={{ background: "linear-gradient(110deg," + [a, b, c].join(",") + ")" }} />
            {name}
            {choice === key && <Icon name="check" size={15} />}
          </button>
        ))}
      </div>
    </details>
  );
}
