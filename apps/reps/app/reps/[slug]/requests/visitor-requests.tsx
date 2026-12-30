"use client";

import type { ComponentProps } from "react";
import { ServiceRequestWorkbench } from "@delegate/web-ui/service-request-workbench";
import { PublicChatText } from "../public-chat-text";

type Props = Omit<ComponentProps<typeof ServiceRequestWorkbench>, "role" | "renderReply">;

export function VisitorRequests(props: Props) {
  // Replies are loaded only after an authenticated workflow read. The download
  // route still verifies the current session and the exact cited version.
  return <ServiceRequestWorkbench {...props} role="visitor" renderReply={message => (
    <PublicChatText text={message.text} ranges={message.citationRanges} messageId={message.id}
      representativeSlug={props.slug} locale={props.locale ?? "zh"} authenticated />
  )} />;
}
