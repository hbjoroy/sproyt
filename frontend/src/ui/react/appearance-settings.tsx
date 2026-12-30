import { CheckField, ChoiceField, Section } from "@sproyt/ui/react";
import type { SproytThemeMode } from "../design-system";

export interface AppearanceHost {
  theme(): SproytThemeMode;
  setTheme(mode: SproytThemeMode): void;
  renderMode(): "view" | "raw";
  setRenderMode(mode: "view" | "raw"): void;
}

const themes = [{ value: "system", label: "Som eininga" }, { value: "light", label: "Lyst" }, { value: "dark", label: "Mørkt" }] as const;
const designs = [
  { value: "kretsrom", label: "Kretsrom", hint: "Rolege flater, med kretsen og samtalane tett saman." },
  { value: "editorial", label: "Redaksjonell", hint: "Den tidlegare drakta, med strekar og meir luft rundt kvar melding." }
] as const;

export function appearanceSummary(theme: SproytThemeMode, kretsrom: boolean): string {
  return `${theme === "system" ? "Tema som eininga" : theme === "dark" ? "Mørkt tema" : "Lyst tema"} · ${kretsrom ? "Kretsrom" : "Redaksjonell"}`;
}

/** Every choice shows at once in the page itself, so it needs no preview and no save button. */
export function AppearanceSettings({ host, kretsrom, onDesign }: { host: AppearanceHost; kretsrom: boolean; onDesign(kretsrom: boolean): void }) {
  return <div className="sp-appearance-page">
    <ChoiceField compact label="Tema" options={themes} value={host.theme()} onChange={host.setTheme} />
    <ChoiceField label="Drakt" options={designs} value={kretsrom ? "kretsrom" : "editorial"} onChange={value => onDesign(value === "kretsrom")} />
    <p className="sp-help">Vala gjeld berre i denne nettlesaren.</p>
    <Section title="Når noko ser feil ut">
      <CheckField toggle label="Vis meldingane som råtekst" hint="Du ser teksten slik han vart skriven, med alle teikna for utheving og lenkjer."
        checked={host.renderMode() === "raw"} onChange={event => host.setRenderMode(event.target.checked ? "raw" : "view")} />
    </Section>
  </div>;
}
