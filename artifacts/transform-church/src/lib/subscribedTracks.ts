import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/toolApi";

export type SubscribedTrackModule = {
  moduleId: number;
  title: string;
  description: string | null;
  assignmentId: number | null;
  dueDate: string | null;
  isNew: boolean;
  completed: boolean;
};

export type SubscribedTrack = {
  trackId: number;
  name: string;
  description: string | null;
  imageUrl: string | null;
  subscribedAt: string;
  totalCount: number;
  completedCount: number;
  newCount: number;
  nextDueDate: string | null;
  modules: SubscribedTrackModule[];
};

export const subscribedTracksQueryKey = ["tracks", "subscribed"] as const;

/** Tracks the signed-in person is subscribed to, with per-module status. */
export function useSubscribedTracks() {
  return useQuery({
    queryKey: subscribedTracksQueryKey,
    queryFn: async (): Promise<SubscribedTrack[]> => {
      const response = await api("/api/tracks/subscribed");
      return response.json();
    },
  });
}
