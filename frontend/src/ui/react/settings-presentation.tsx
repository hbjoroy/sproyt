import { Row, Section } from "@sproyt/ui/react";
import type { ReactNode } from "react";

type SettingsSectionProps = { title: string; description?: string; children: ReactNode };

/** The visible heading is enough here; these groups are not page landmarks. */
export function SettingsSection(props: SettingsSectionProps) {
  return <Section aria-label={undefined} {...props} />;
}

export function SettingsContext({ scope, role }: { scope: string; role?: string }) {
  return <p className="sp-settings-context"><span>{scope}</span>{role && <><span aria-hidden="true"> · </span><span>{role}</span></>}</p>;
}

type SettingsRowProps = { label: string; detail?: string; onClick: () => void; disabled?: boolean; children?: ReactNode };

export function SettingsRow({ children, ...props }: SettingsRowProps) {
  return <Row {...props} trailing={children} />;
}

export function SettingsSummary({ label, value, tone = "neutral" }: { label: string; value: string; tone?: "neutral" | "warning" }) {
  // Text remains present in both tones so colour is never the only signal.
  return <div className="sp-settings-summary" data-tone={tone}><span>{label}</span><strong>{value}</strong></div>;
}
