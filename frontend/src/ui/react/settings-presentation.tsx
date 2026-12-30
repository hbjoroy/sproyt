import { Row, Section } from "@sproyt/ui/react";
import type { ReactNode } from "react";

type SettingsSectionProps = { title: string; description?: string; action?: ReactNode; children: ReactNode };

/** The visible heading is enough here; these groups are not page landmarks. */
export function SettingsSection(props: SettingsSectionProps) {
  return <Section aria-label={undefined} {...props} />;
}

type SettingsRowProps = { label: string; detail?: string; leading?: ReactNode; onClick: () => void; disabled?: boolean; children?: ReactNode };

export function SettingsRow({ children, ...props }: SettingsRowProps) {
  return <Row {...props} trailing={children} />;
}

export function SettingsSummary({ label, value, tone = "neutral" }: { label: string; value: string; tone?: "neutral" | "warning" }) {
  // Text remains present in both tones so colour is never the only signal.
  return <div className="sp-settings-summary" data-tone={tone}><span>{label}</span><strong>{value}</strong></div>;
}
