"use client";

import { useMemo, useState, type ComponentProps } from "react";
import { ServiceRequestWorkbench } from "@delegate/web-ui/service-request-workbench";
import { createVisitorRequestFetch } from "../visitor-request-fetch";
import { PublicChatText } from "../public-chat-text";

type Props = Omit<ComponentProps<typeof ServiceRequestWorkbench>, "role" | "renderReply" | "requestFetch">;

export function VisitorRequests(props: Props) {
  const [revision, setRevision] = useState(0);
  // Remount the entire form on a session change, including nested draft inputs,
  // selection, pending writes and replay keys. Ignore late replies after reset.
  const requestFetch = useMemo(() => {
    let verified = false;
    function onChange() {
      // A conflict on the very first history read has no visible form to
      // discard. Retry on refresh or the normal poll, never in a remount loop.
      if (!verified) {
        client = createVisitorRequestFetch({ onChange });
        return;
      }
      setRevision(previous => previous === revision ? previous + 1 : previous);
    }
    let client = createVisitorRequestFetch({ onChange });
    return async (url: string, init: RequestInit) => {
      const response = await client(url, init);
      if (response.ok && init.method === "GET" && url.endsWith("/chat")) verified = true;
      return response;
    };
  }, [props.slug, revision]);

  // Replies are loaded only after an authenticated workflow read. The download
  // route still verifies the current session and the exact cited version.
  return <ServiceRequestWorkbench key={props.slug + ":" + revision} {...props} role="visitor" requestFetch={requestFetch} renderReply={message => (
    <PublicChatText text={message.text} ranges={message.citationRanges} messageId={message.id}
      representativeSlug={props.slug} locale={props.locale ?? "zh"} authenticated />
  )} />;
}
