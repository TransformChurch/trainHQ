import { useState } from "react";
import { Link } from "wouter";
import { CheckCircle2, ChevronDown, Circle, Clock, Layers, Sparkles } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import type { SubscribedTrack } from "@/lib/subscribedTracks";

/**
 * One assigned (subscribed) track shown as a single card. Tap the header to
 * expand it and see every module in the track with its status.
 */
export function SubscribedTrackCard({ track, defaultOpen = false }: { track: SubscribedTrack; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const percent = track.totalCount > 0 ? Math.round((track.completedCount / track.totalCount) * 100) : 0;
  const done = track.totalCount > 0 && track.completedCount === track.totalCount;
  const nextModule = track.modules.find(module => !module.completed);

  return (
    <Card className={`overflow-hidden border-l-4 shadow-sm ${track.newCount > 0 ? "border-l-primary bg-primary/5" : "border-l-primary/40"}`}>
      <button
        type="button"
        onClick={() => setOpen(value => !value)}
        aria-expanded={open}
        className="w-full text-left p-4 sm:p-5 flex items-start gap-3 hover:bg-muted/30 transition-colors"
      >
        <div className="mt-0.5 rounded-md bg-primary/10 p-2 text-primary shrink-0">
          <Layers className="w-5 h-5" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap mb-1">
            <span className="text-xs font-semibold uppercase tracking-wider text-primary bg-primary/10 px-2 py-0.5 rounded-full">
              Track
            </span>
            {track.newCount > 0 && (
              <span className="text-xs font-semibold text-white bg-primary px-2 py-0.5 rounded-full flex items-center gap-1">
                <Sparkles className="w-3 h-3" /> {track.newCount} new
              </span>
            )}
            {track.nextDueDate && !done && (
              <span className="text-xs text-muted-foreground flex items-center gap-1">
                <Clock className="w-3 h-3" /> Due {new Date(track.nextDueDate).toLocaleDateString()}
              </span>
            )}
          </div>
          <h3 className="text-lg font-bold leading-tight">{track.name}</h3>
          <div className="mt-2 flex items-center gap-3">
            <Progress value={percent} className="h-2 flex-1" />
            <span className="text-xs text-muted-foreground shrink-0">
              {done ? (
                <span className="text-green-600 font-medium flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5" /> Complete</span>
              ) : (
                `${track.completedCount} of ${track.totalCount} done`
              )}
            </span>
          </div>
        </div>
        <ChevronDown className={`w-5 h-5 mt-1 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`} />
      </button>

      {open && (
        <div className="border-t border-border">
          {track.description && (
            <p className="px-4 sm:px-5 pt-3 text-sm text-muted-foreground">{track.description}</p>
          )}
          {track.modules.length === 0 ? (
            <p className="px-4 sm:px-5 py-4 text-sm text-muted-foreground">No modules in this track yet. New ones will show up here automatically.</p>
          ) : (
            <ol className="divide-y divide-border">
              {track.modules.map((module, index) => (
                <li key={module.moduleId}>
                  <Link
                    href={`/modules/${module.moduleId}`}
                    className="flex items-center gap-3 px-4 sm:px-5 py-3 hover:bg-muted/40 transition-colors"
                  >
                    {module.completed
                      ? <CheckCircle2 className="w-5 h-5 text-green-600 shrink-0" />
                      : <Circle className="w-5 h-5 text-muted-foreground/50 shrink-0" />}
                    <div className="flex-1 min-w-0">
                      <p className={`text-sm font-medium truncate ${module.completed ? "text-muted-foreground" : ""}`}>
                        <span className="text-muted-foreground mr-1.5">{index + 1}.</span>{module.title}
                      </p>
                      {module.dueDate && !module.completed && (
                        <p className="text-xs text-muted-foreground">Due {new Date(module.dueDate).toLocaleDateString()}</p>
                      )}
                    </div>
                    {module.isNew && !module.completed && (
                      <span className="text-[10px] font-semibold uppercase text-primary bg-primary/10 px-1.5 py-0.5 rounded-full shrink-0">New</span>
                    )}
                  </Link>
                </li>
              ))}
            </ol>
          )}
          {nextModule && (
            <div className="px-4 sm:px-5 py-3 border-t border-border bg-muted/20">
              <Link href={`/modules/${nextModule.moduleId}`}>
                <Button size="sm" className="w-full sm:w-auto">
                  {track.completedCount === 0 ? "Start Track" : "Continue"}: {nextModule.title}
                </Button>
              </Link>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
