import { useQueryClient } from "@tanstack/react-query";
import { Button } from "../components/ui/button.tsx";
import { denied } from "./data.ts";

export function Loading() {
  return <p role="status" className="p-4 text-center text-sm text-muted-foreground">正在同步…</p>;
}

export function Failure({ error }: { error?: unknown }) {
  const client = useQueryClient();
  const unavailable = !error || denied(error);
  return (
    <div role="alert" className="flex flex-col items-center gap-3 p-6 text-center">
      <p>{unavailable ? "无权查看或任务已不存在。" : "同步失败，请检查网络连接。"}</p>
      {unavailable ? <a href="/" className="text-brand underline">返回任务概览</a> :
        <Button variant="outline" onClick={() => void client.invalidateQueries()}>重新同步</Button>}
    </div>
  );
}
