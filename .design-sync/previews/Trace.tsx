import {
  Icons,
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@retainer/web-ui';

export const AgentSteps = () => (
  <Trace className="text-sm">
    <div>
      <TraceLine>
        <TraceIcon>
          <Icons.Search />
        </TraceIcon>
        <TraceTitle>Searched people</TraceTitle>
        <TraceDescription>3 results</TraceDescription>
      </TraceLine>
    </div>
    <TraceCollapsible defaultOpen>
      <TraceCollapsibleTrigger>
        <TraceLine>
          <TraceIcon>
            <Icons.FileText />
          </TraceIcon>
          <TraceTitle>Read the last call</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        Priya asked for pricing for two clinics before Friday.
      </TraceCollapsibleContent>
    </TraceCollapsible>
    <div>
      <TraceLine status="error">
        <TraceIcon>
          <Icons.CircleAlert />
        </TraceIcon>
        <TraceTitle>Couldn’t send the email</TraceTitle>
      </TraceLine>
    </div>
  </Trace>
);
