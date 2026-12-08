// Vocabulary query keys and queryOptions (design-review §44 D2, slice 1a).
// Components call `useQuery(vocabListQueryOptions(enabled))` directly without 1-line wrapper hooks.
import { queryOptions } from "@tanstack/react-query";
import { api, type VocabEntry } from "../api.ts";

export const EMPTY_VOCAB: VocabEntry[] = [];

export const vocabKeys = {
  all: ["vocab"] as const,
  list: () => [...vocabKeys.all, "list"] as const,
};

export const vocabListQueryOptions = (enabled = true) =>
  queryOptions({
    queryKey: vocabKeys.list(),
    queryFn: () => api.vocabList(),
    enabled,
  });
