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
  const requestFetch = useMemo(() => createVisitorRequestFetch({
    onChange: () => setRevision(previous => previous === revision ? previous + 1 : previous),
  }), [props.slug, revision]);

  // Replies are loaded only after an authenticated workflow read. The download
  // route still verifies the current session and the exact cited version.
  return <ServiceRequestWorkbench key={props.slug + ":" + revision} {...props} role="visitor" requestFetch={requestFetch} renderReply={message => (
    <PublicChatText text={message.text} ranges={message.citationRanges} messageId={message.id}
      representativeSlug={props.slug} locale={props.locale ?? "zh"} authenticated />
  )} />;
}
