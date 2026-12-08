import { useGetVideo, useUpsertWatchProgress, useAddToQueue, useRemoveFromQueue, getGetVideoQueryKey, useListQueue } from "@workspace/api-client-react";
import { useParams, Link } from "wouter";
import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { ArrowLeft, Clock, BookmarkPlus, BookmarkMinus, FileText, ExternalLink } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { useStorageUrl } from "@/lib/storageUrl";

export default function WatchVideo() {
  const { videoId: videoIdStr } = useParams();
  const videoId = Number(videoIdStr);
  const { data: video, isLoading } = useGetVideo(videoId, {
    query: { enabled: !!videoId, queryKey: getGetVideoQueryKey(videoId) }
  });
  
  const { mutate: upsertProgress } = useUpsertWatchProgress();
  const { mutate: addToQueue } = useAddToQueue();
  const { mutate: removeFromQueue } = useRemoveFromQueue();
  const { data: queue } = useListQueue();
  
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const videoRef = useRef<HTMLVideoElement>(null);
  const uploadedVideoUrl = useStorageUrl(video?.videoType === "upload" ? video.url : null);
  
  const inQueue = queue?.some(q => q.videoId === videoId);

  const handleMarkComplete = () => {
    upsertProgress({
      videoId,
      data: { progressPercent: 100, completed: true }
    }, {
      onSuccess: () => {
        toast({ title: "Video marked as completed" });
        queryClient.invalidateQueries({ queryKey: getGetVideoQueryKey(videoId) });
      }
    });
  };

  const handleToggleQueue = () => {
    if (inQueue) {
      removeFromQueue({ videoId }, {
        onSuccess: () => {
          toast({ title: "Removed from queue" });
          queryClient.invalidateQueries({ queryKey: ['/api/queue'] });
        }
      });
    } else {
      addToQueue({ videoId }, {
        onSuccess: () => {
          toast({ title: "Added to queue" });
          queryClient.invalidateQueries({ queryKey: ['/api/queue'] });
        }
      });
    }
  };

  if (isLoading || !video) {
    return <div className="p-8 text-center">Loading video...</div>;
  }

  const videoType = video.videoType ?? "embed";

  const renderPlayer = () => {
    if (videoType === "upload") {
      return (
        <video
          ref={videoRef}
          src={uploadedVideoUrl}
          className="w-full h-full bg-black"
          controls
          controlsList="nodownload"
          onEnded={handleMarkComplete}
        />
      );
    }
    if (videoType === "drive" || video.url.includes("drive.google.com")) {
      return (
        <div className="relative w-full h-full">
          <iframe
            src={video.url}
            className="w-full h-full border-0"
            allowFullScreen
            allow="autoplay; fullscreen; picture-in-picture"
          />
          {/* Blocks the Google Drive pop-out button in the top-right corner of the player.
              Kept small on phones so it doesn't swallow taps meant for the player itself. */}
          <div
            className="absolute top-0 right-0 z-10 h-12 w-12 sm:h-[92px] sm:w-[120px]"
            style={{ cursor: "default" }}
            title=""
          />
        </div>
      );
    }
    return (
      <iframe
        src={video.url}
        className="w-full h-full border-0"
        allowFullScreen
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
      />
    );
  };

  return (
    <div className="max-w-4xl mx-auto space-y-6 animate-in fade-in duration-500">
      <Link href={`/modules/${video.moduleId}`} className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground transition-colors">
        <ArrowLeft className="w-4 h-4 mr-1" /> Back to Module
      </Link>
      
      <div className="space-y-4">
        <h1 className="text-2xl md:text-3xl font-bold font-serif text-foreground">{video.title}</h1>
        
        {/* Full-bleed on phones so the video gets the whole screen width */}
        <div className="-mx-4 sm:mx-0 aspect-video bg-black sm:rounded-xl overflow-hidden shadow-lg sm:border border-border">
          {renderPlayer()}
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4 p-3 sm:p-4 bg-muted/30 rounded-xl border border-border">
          <div className="flex items-center gap-3 sm:gap-4">
            <Button onClick={handleMarkComplete} variant="outline" className="flex-1 sm:flex-none h-11 sm:h-10 text-primary hover:text-primary">
              Mark as Completed
            </Button>
            {video.durationSeconds && (
              <div className="flex shrink-0 items-center gap-1 text-sm text-muted-foreground">
                <Clock className="w-4 h-4" />
                {Math.floor(video.durationSeconds / 60)}:{String(video.durationSeconds % 60).padStart(2, '0')}
              </div>
            )}
          </div>

          <Button onClick={handleToggleQueue} variant="ghost" size="sm" className={`h-11 sm:h-9 ${inQueue ? "text-primary" : "text-muted-foreground"}`}>
            {inQueue ? (
              <><BookmarkMinus className="w-4 h-4 mr-2" /> Remove from Queue</>
            ) : (
              <><BookmarkPlus className="w-4 h-4 mr-2" /> Save for Later</>
            )}
          </Button>
        </div>
        
        <div className="prose max-w-none dark:prose-invert">
          <p>{video.description}</p>
        </div>

        {video.document && (
          <a
            href={video.document.driveUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-3 rounded-xl border border-border bg-muted/30 px-4 py-3 text-sm transition-colors hover:bg-muted/50"
          >
            <FileText className="h-4 w-4 shrink-0 text-primary" />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">{video.document.title}</span>
            <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </a>
        )}
      </div>
    </div>
  );
}