// "Your Growth Track" on the Dashboard (2026-12-08): the signed-in person's
// Thrive / Baptism / Serve Class / ... checklist from their Planning Center
// data, with the first unfinished step called out as what to do next.
// Data and rules: api-server lib/growthPath.ts. Admins set the steps in
// Tool Management > Growth Track.
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Check, CircleHelp, ExternalLink, Flag, Sprout, UserPen } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { api } from "@/lib/toolApi";

type StepState = "done" | "next" | "upcoming" | "untracked";

type GrowthStep = {
  key: string;
  label: string;
  state: StepState;
  detail: string | null;
  blankOnProfile: boolean;
  nextText: string | null;
  actionLabel: string | null;
  actionUrl: string | null;
};

type GrowthResponse =
  | { visible: false }
  | { visible: true; linked: false }
  | {
      visible: true;
      linked: true;
      profileFound: boolean;
      updatedAt: string | null;
      profileUrl: string | null;
      steps: GrowthStep[];
      completed: number;
      total: number;
      nextKey: string | null;
      blankCount: number;
    };

function ActionButton({ step }: { step: GrowthStep }) {
  if (!step.actionUrl) return null;
  const content = (
    <>
      {step.actionLabel} <ArrowRight className="ml-1 h-4 w-4" />
    </>
  );
  return step.actionUrl.startsWith("/") ? (
    <Link href={step.actionUrl}>
      <Button size="sm">{content}</Button>
    </Link>
  ) : (
    <Button size="sm" asChild>
      <a href={step.actionUrl} target="_blank" rel="noopener noreferrer">{content}</a>
    </Button>
  );
}

function StepDot({ state, index, blank }: { state: StepState; index: number; blank: boolean }) {
  if (state === "done") {
    return (
      <span className="relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-green-600 text-white shadow-sm">
        <Check className="h-5 w-5" strokeWidth={3} />
      </span>
    );
  }
  if (blank && state !== "next") {
    return (
      <span className="relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border-2 border-dashed border-amber-400 bg-amber-50 text-amber-600">
        <CircleHelp className="h-4 w-4" />
      </span>
    );
  }
  if (state === "next") {
    return (
      <span className="relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border-2 border-primary bg-primary/10 text-sm font-bold text-primary ring-4 ring-primary/15">
        {index + 1}
      </span>
    );
  }
  return (
    <span className="relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border-2 border-border bg-background text-sm font-semibold text-muted-foreground">
      {index + 1}
    </span>
  );
}

export function GrowthTrackStatus() {
  const { data, isLoading, isError } = useQuery<GrowthResponse>({
    queryKey: ["growth-path", "me"],
    queryFn: async () => (await api("/api/growth-path/me")).json(),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  if (isLoading) return <div className="h-48 animate-pulse rounded-xl bg-muted" />;
  // Quietly leave it off the dashboard if it can't load or is turned off.
  if (isError || !data || !data.visible) return null;

  if (!data.linked || !data.profileFound) {
    return (
      <Card className="border-dashed shadow-sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-xl"><Sprout className="h-5 w-5 text-primary" /> Your Growth Track</CardTitle>
          <CardDescription>
            {!data.linked
              ? "Sign in with Planning Center (Church Center) to see your growth track: Thrive, baptism, Serve Class and your next steps."
              : "We couldn't find your Planning Center profile. Try signing out and back in with Church Center."}
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  // Steps without data behind them are hidden from members.
  const steps = data.steps.filter((step) => step.state !== "untracked");
  if (!steps.length) return null;
  const next = steps.find((step) => step.state === "next") ?? null;
  const percent = data.total ? Math.round((data.completed / data.total) * 100) : 0;
  const nextIndex = next ? steps.indexOf(next) : -1;

  return (
    <Card className="overflow-hidden shadow-sm">
      <CardHeader className="pb-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-xl"><Sprout className="h-5 w-5 text-primary" /> Your Growth Track</CardTitle>
            <CardDescription className="mt-1">
              {next
                ? `You're on step ${nextIndex + 1} of ${steps.length}: ${next.label}.`
                : "You've completed every step. Thank you for growing with us!"}
            </CardDescription>
          </div>
          <div className="min-w-40 sm:text-right">
            <p className="text-sm font-medium">{data.completed} of {data.total} complete</p>
            <Progress value={percent} className="mt-2 h-2" />
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        {/* Checkpoints: a row on wide screens, a list on phones. */}
        <ol className="grid gap-4 md:flex md:gap-0">
          {steps.map((step, index) => (
            <li key={step.key} className="relative flex items-start gap-3 md:flex-1 md:flex-col md:items-center md:gap-2 md:text-center">
              {index < steps.length - 1 && (
                <span
                  aria-hidden
                  className={`absolute left-[17px] top-9 h-[calc(100%-1.25rem)] w-0.5 md:left-[calc(50%+18px)] md:top-[17px] md:h-0.5 md:w-[calc(100%-36px)] ${
                    step.state === "done" ? "bg-green-600" : "bg-border"
                  }`}
                />
              )}
              <StepDot state={step.state} index={index} blank={step.blankOnProfile} />
              <div className="min-w-0 md:px-1">
                <p className={`text-sm font-semibold leading-tight ${step.state === "upcoming" ? "text-muted-foreground" : "text-foreground"} ${step.state === "next" ? "text-primary" : ""}`}>
                  {step.label}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {step.state === "done"
                    ? step.detail ?? "Complete"
                    : step.blankOnProfile
                      ? <span className="text-amber-700">{step.state === "next" ? "Next step · " : ""}Not on your profile</span>
                      : step.state === "next" ? "Next step" : step.detail ?? "Not yet"}
                </p>
              </div>
              <span className="sr-only">{step.state === "done" ? "Completed" : step.state === "next" ? "Your next step" : "Not completed yet"}</span>
            </li>
          ))}
        </ol>

        {data.blankCount > 0 && (
          <div className="flex flex-col gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <UserPen className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
              <div>
                <p className="font-semibold text-amber-900">
                  {data.blankCount === 1 ? "1 step isn't" : `${data.blankCount} steps aren't`} on your Planning Center profile yet
                </p>
                <p className="mt-0.5 text-sm text-amber-800">
                  Already done {steps.filter((step) => step.blankOnProfile).map((step) => step.label).join(", ")}?
                  Update your profile{data.profileUrl ? "" : " in the Church Center app"} and it will check off here.
                </p>
              </div>
            </div>
            {data.profileUrl && (
              <Button size="sm" variant="outline" className="shrink-0 border-amber-300 text-amber-900 hover:bg-amber-100" asChild>
                <a href={data.profileUrl} target="_blank" rel="noopener noreferrer">Update my profile <ExternalLink className="ml-1 h-3.5 w-3.5" /></a>
              </Button>
            )}
          </div>
        )}

        {next && (
          <div className="flex flex-col gap-3 rounded-lg border border-primary/25 bg-primary/5 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <Flag className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <div>
                <p className="font-semibold">Next step: {next.label}</p>
                {next.nextText && <p className="mt-0.5 text-sm text-muted-foreground">{next.nextText}</p>}
              </div>
            </div>
            <div className="shrink-0"><ActionButton step={next} /></div>
          </div>
        )}

        {data.updatedAt && (
          <p className="text-xs text-muted-foreground">
            From your Planning Center profile as of {new Date(data.updatedAt).toLocaleDateString()}.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
