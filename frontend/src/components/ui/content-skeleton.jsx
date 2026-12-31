import { cn } from "@/lib/utils";
// Placeholders shown until data arrives. Button spinners ("Saving…") stay as they are.
const WIDTHS = ["w-3/4", "w-1/2", "w-2/3", "w-5/6", "w-2/5"];
const times = (n) => Array.from({ length: n }, (_, i) => i);
const box = "rounded-lg border-2 border-black bg-white";
function Bar({ className }) {
    return (<div className={cn("animate-pulse motion-reduce:animate-none rounded bg-slate-200", className)}/>);
}
function Rows({ rows }) {
    return (<div className="w-full text-left">
      {times(rows).map((r) => (<div key={r} className="flex gap-6 border-b border-black/10 px-3 py-4 last:border-b-0">
          {times(4).map((c) => (<div key={c} className={cn("min-w-0 flex-1", c > 1 && "hidden sm:block")}>
              <Bar className={cn("h-4", WIDTHS[(r + c) % WIDTHS.length])}/>
            </div>))}
        </div>))}
    </div>);
}
function Fields({ rows }) {
    return (<div className={cn(box, "grid gap-6 p-6 sm:grid-cols-2")}>
      {times(rows).map((i) => (<div key={i} className="space-y-2">
          <Bar className="h-3 w-24"/>
          <Bar className="h-10 w-full"/>
        </div>))}
    </div>);
}
function Dashboard({ rows }) {
    return (<div className="space-y-6">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {times(4).map((i) => (<div key={i} className={cn(box, "space-y-3 p-4")}>
            <Bar className="h-3 w-20 max-w-full"/>
            <Bar className="h-8 w-16"/>
          </div>))}
      </div>
      <div className={cn(box, "p-6")}>
        <Bar className="h-48 w-full"/>
      </div>
      <div className={box}>
        <Rows rows={rows}/>
      </div>
    </div>);
}
function Status({ className, children }) {
    return (<div role="status" aria-label="Loading" className={cn("w-full", className)}>
      {children}
    </div>);
}
/** Stands in for a page section, table body (inside its <td colSpan>) or dialog while it loads. */
export function ContentSkeleton({ variant = "list", rows = 6, className, }) {
    const Shape = variant === "form" ? Fields : variant === "dashboard" ? Dashboard : Rows;
    return (<Status className={className}>
      <Shape rows={rows}/>
    </Status>);
}
/** Sidebar, header and content: shown while a page's code is being downloaded. */
export function AppShellSkeleton() {
    return (<Status className="flex min-h-screen bg-[#F0F6FF]">
      <div className="hidden w-64 shrink-0 space-y-5 border-r-2 border-black bg-white p-5 lg:block">
        <Bar className="mb-8 h-10 w-36"/>
        {times(9).map((i) => (<Bar key={i} className={cn("h-5", WIDTHS[i % WIDTHS.length])}/>))}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex h-16 items-center justify-between border-b-2 border-black bg-white px-6">
          <Bar className="h-6 w-40"/>
          <Bar className="h-9 w-9 rounded-full"/>
        </div>
        <div className="p-4 sm:p-6">
          <Dashboard rows={4}/>
        </div>
      </div>
    </Status>);
}
