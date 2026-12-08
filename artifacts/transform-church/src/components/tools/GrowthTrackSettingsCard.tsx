// Tool Management > Growth Track (2026-12-08): the steps on everyone's
// Dashboard "Your Growth Track" card -- order, names, the "what to do next"
// text and link, and which steps are on. API: /api/growth-path/settings
// (api-server routes/growthPath.ts).
import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Loader2, Save, Sprout } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { api } from "@/lib/toolApi";

type StepKey = "thrive" | "baptism" | "serveClass" | "serving" | "transform" | "tcCollege" | "leadership";

type Step = {
  key: StepKey;
  enabled: boolean;
  label: string;
  nextText: string;
  actionLabel: string;
  actionUrl: string;
};

type Settings = {
  showOnDashboard: boolean;
  steps: Step[];
  baptizedField: string | null;
  transformWeeks: number;
  profileUrl: string;
};

type SettingsResponse = {
  settings: Settings;
  sources: Record<StepKey, boolean>;
  syncedFields: { key: string; label: string }[];
  resolved: { baptized: string | null };
};

// What checks each step off, and what to set up if it isn't tracked yet.
const DATA_SOURCE: Record<StepKey, { done: string; setup: string }> = {
  thrive: { done: "Their Thrive field in Planning Center has a value.", setup: "No synced field named \"Thrive\". Check the Planning Center people sync card (Database tab)." },
  baptism: { done: "Their Baptized? field in Planning Center has a value.", setup: "No synced field named \"Baptized\". Pick one below or check the people sync card." },
  serveClass: { done: "Their Serve Class field in Planning Center has a value.", setup: "Add your Serve Class field to the Planning Center people sync (Database tab)." },
  serving: { done: "Their Last Served date is within the engagement serving window.", setup: "No synced \"Last Served\" field. Check the people sync card." },
  transform: { done: "They attended a Transform item (Engagement tab) recently.", setup: "Track at least one Transform group or event on the Engagement tab." },
  tcCollege: { done: "They checked in at a TC College item in the last 26 weeks.", setup: "Track a TC College event on the Engagement tab." },
  leadership: { done: "The Leadership field picked on the Engagement tab has a value.", setup: "Pick a Leadership field on the Engagement tab." },
};

const selectClass = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm";

export function GrowthTrackSettingsCard() {
  const { toast } = useToast();
  const [data, setData] = useState<SettingsResponse | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setLoadError("");
    try {
      const response: SettingsResponse = await (await api("/api/growth-path/settings")).json();
      setData(response);
      setDraft(response.settings);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Request failed.");
    }
  };

  useEffect(() => { load(); }, []);

  if (!draft || !data) {
    return (
      <Card>
        <CardContent className="p-6 text-sm">
          {loadError ? (
            <div className="space-y-2">
              <p className="font-medium text-destructive">Growth track settings could not be loaded.</p>
              <p className="text-muted-foreground">{loadError}</p>
              <Button size="sm" variant="outline" onClick={load}>Retry</Button>
            </div>
          ) : (
            <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading growth track settings…</p>
          )}
        </CardContent>
      </Card>
    );
  }

  const updateStep = (key: StepKey, patch: Partial<Step>) =>
    setDraft({ ...draft, steps: draft.steps.map((step) => (step.key === key ? { ...step, ...patch } : step)) });

  const move = (index: number, delta: number) => {
    const steps = [...draft.steps];
    const [step] = steps.splice(index, 1);
    steps.splice(index + delta, 0, step);
    setDraft({ ...draft, steps });
  };

  const save = async () => {
    setSaving(true);
    try {
      const response = await (await api("/api/growth-path/settings", { method: "PUT", body: JSON.stringify(draft) })).json();
      setDraft(response.settings);
      setData({ ...data, settings: response.settings });
      toast({ title: "Growth track saved" });
    } catch (error) {
      toast({ title: "Could not save", description: error instanceof Error ? error.message : "Request failed.", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const dirty = JSON.stringify(draft) !== JSON.stringify(data.settings);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Sprout className="h-5 w-5 text-primary" /> Growth Track on the Dashboard</CardTitle>
        <CardDescription>
          Everyone signed in with Planning Center sees these steps on their Dashboard. A step is checked off from their
          Planning Center profile (the database's synced copy), and the first unchecked step, in this order,
          is shown as their next step. Steps finished out of order still show as checked.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="flex items-center justify-between gap-4 rounded-md border p-3">
          <div>
            <Label htmlFor="growth-show">Show on the Dashboard</Label>
            <p className="text-xs text-muted-foreground">Turn off to hide the card for everyone.</p>
          </div>
          <Switch id="growth-show" checked={draft.showOnDashboard} onCheckedChange={(checked) => setDraft({ ...draft, showOnDashboard: checked })} />
        </div>

        <ol className="space-y-3">
          {draft.steps.map((step, index) => {
            const tracked = data.sources[step.key];
            return (
              <li key={step.key} className={`rounded-md border p-4 ${step.enabled ? "" : "bg-muted/40"}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/10 text-xs font-bold text-primary">{index + 1}</span>
                  <Input aria-label="Step name" className="h-8 max-w-56 font-medium" value={step.label} maxLength={60}
                    onChange={(event) => updateStep(step.key, { label: event.target.value })} />
                  {!tracked && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">Not tracked yet: hidden from members</span>}
                  <div className="ml-auto flex items-center gap-1">
                    <Button size="icon" variant="ghost" aria-label={`Move ${step.label} up`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp className="h-4 w-4" /></Button>
                    <Button size="icon" variant="ghost" aria-label={`Move ${step.label} down`} disabled={index === draft.steps.length - 1} onClick={() => move(index, 1)}><ArrowDown className="h-4 w-4" /></Button>
                    <Switch aria-label={`Show ${step.label}`} checked={step.enabled} onCheckedChange={(checked) => updateStep(step.key, { enabled: checked })} />
                  </div>
                </div>
                <p className="mt-2 text-xs text-muted-foreground">
                  Checked off when: {DATA_SOURCE[step.key].done}
                  {!tracked && <span className="block text-amber-700">{DATA_SOURCE[step.key].setup}</span>}
                </p>
                {step.enabled && (
                  <div className="mt-3 grid gap-3 md:grid-cols-[2fr_1fr_2fr]">
                    <div className="space-y-1">
                      <Label className="text-xs">What to do next (shown when this is their next step)</Label>
                      <Textarea rows={2} maxLength={400} value={step.nextText} onChange={(event) => updateStep(step.key, { nextText: event.target.value })} />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Button text</Label>
                      <Input maxLength={40} placeholder="Take this step" value={step.actionLabel} onChange={(event) => updateStep(step.key, { actionLabel: event.target.value })} />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Button link (optional)</Label>
                      <Input maxLength={500} placeholder="https://… sign-up form or Church Center page" value={step.actionUrl} onChange={(event) => updateStep(step.key, { actionUrl: event.target.value })} />
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ol>

        <div className="space-y-1">
          <Label htmlFor="growth-profile-url">"Update my profile" link</Label>
          <Input id="growth-profile-url" maxLength={500} placeholder="https://yourchurch.churchcenter.com/me/profile" value={draft.profileUrl}
            onChange={(event) => setDraft({ ...draft, profileUrl: event.target.value })} />
          <p className="text-xs text-muted-foreground">
            When Thrive, Baptism or Serve Class is blank on someone's Planning Center profile, their card asks them to update it,
            with a button to this page. Leave empty to just say "in the Church Center app".
          </p>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="growth-baptized">Baptism field</Label>
            <select id="growth-baptized" className={selectClass} value={draft.baptizedField ?? ""}
              onChange={(event) => setDraft({ ...draft, baptizedField: event.target.value || null })}>
              <option value="">Automatic (a synced field named "Baptized")</option>
              {data.syncedFields.map((field) => <option key={field.key} value={field.key}>{field.label}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="growth-weeks">Transform group counts if attended in the last</Label>
            <div className="flex items-center gap-2">
              <Input id="growth-weeks" type="number" min={1} max={52} className="w-24" value={draft.transformWeeks}
                onChange={(event) => setDraft({ ...draft, transformWeeks: Number(event.target.value) })} />
              <span className="text-sm text-muted-foreground">weeks</span>
            </div>
          </div>
        </div>

        <div className="flex justify-end">
          <Button onClick={save} disabled={saving || !dirty}>
            {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />} Save growth track
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
