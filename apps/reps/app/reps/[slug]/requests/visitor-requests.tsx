"use client";

import { useMemo, useState, type ComponentProps } from "react";
import { ServiceRequestWorkbench } from "@delegate/web-ui/service-request-workbench";
import { createVisitorRequestFetch } from "../visitor-request-fetch";
import { PublicChatText } from "../public-chat-text";

type Props = Omit<ComponentProps<typeof ServiceRequestWorkbench>, "role" | "renderReply" | "requestFetch">;

export function VisitorRequests(props: Props) {
  return <VisitorSession key={props.slug} {...props} />;
}

function VisitorSession(props: Props) {
  const [{ revision, failures }, setSession] = useState({ revision: 0, failures: 0 });
  // Remount the entire form on a session change, including nested draft inputs,
  // selection, pending writes and replay keys. Ignore late replies after reset.
  const requestFetch = useMemo(() => createVisitorRequestFetch({
    onChange: () => setSession(current => current.revision === revision
      ? { revision: revision + 1, failures: current.failures + 1 }
      : current),
    // A workflow read alone cannot prove that chat accepted its markers.
    onHistoryVerified: () => setSession(current => current.revision === revision && current.failures
      ? { revision, failures: 0 }
      : current),
  }), [props.slug, revision]);

  if (failures >= 2) {
    const english = props.locale === "en";
    return <main className="sr-workbench localized-shell" lang={english ? "en" : "zh-CN"}>
      <div className="sr-feedback sr-error" role="alert">
        {english ? "Your session changed. Verify it again to load your requests." : "登录状态已变化，请重新验证后查看申请。"}
      </div>
      <button className="sr-primary" onClick={() => setSession({ revision: revision + 1, failures: 0 })}>
        {english ? "Verify again" : "重新验证"}
      </button>
    </main>;
  }

  // Replies are loaded only after an authenticated workflow read. The download
  // route still verifies the current session and the exact cited version.
  return <ServiceRequestWorkbench key={props.slug + ":" + revision} {...props} role="visitor" requestFetch={requestFetch} renderReply={message => (
    <PublicChatText text={message.text} ranges={message.citationRanges} messageId={message.id}
      representativeSlug={props.slug} locale={props.locale ?? "zh"} authenticated />
  )} />;
}
