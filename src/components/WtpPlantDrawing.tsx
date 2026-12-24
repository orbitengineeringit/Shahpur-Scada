import { memo, useId, type CSSProperties } from 'react';
import WtpVessels from './WtpVessels';
import WtpMachinery from './WtpMachinery';
import type { WtpProcessActivity } from '@/lib/wtpProcessActivity';

type PlantProps = {
  activity: WtpProcessActivity;
  clearLevel: number | null;
  backwashLevel: number | null;
  inletTurbidity: number | null;
  pressure1: number | null;
  pressure2: number | null;
  headerPressure: number | null;
};

const palette = {
  raw: ['#594229','#986632','#d2a55e','#ffebbf'],
  mixed: ['#595033','#a38d48','#c5b66b','#fff6d7'],
  settled: ['#145958','#208786','#52ccba','#ddfff4'],
  filtered: ['#13547c','#118eb1','#48def1','#efffff'],
  wash: ['#373f74','#5567b0','#889cf1','#ecf1ff'],
  water: ['#093e62', '#167ead', '#36cfed', '#dbffff'],
  sludge: ['#603315', '#934d21', '#c58b50', '#eed3ae'],
  alum: ['#824517', '#cf5709', '#ff922e', '#ffe2a1'],
  lime: ['#8e6713', '#c8a10b', '#ffd943', '#fff2b6'],
  polymer: ['#1c621a', '#2a942b', '#74cf4d', '#deffac'],
};

function Pipe({ d, route, fluid = 'water', active, rate, width = 16, flowPath = d }: {
  d: string; route?: string; fluid?: keyof typeof palette; active?: boolean | null; rate?: number | null;
  width?: number; flowPath?: string;
}) {
  const [edge, shadow, body, gloss] = palette[fluid];
  const period = rate && rate > 0 ? `${Math.max(0.62, 2.35 / (1 + rate / 72))}s` : undefined;
  return (
    <g className="wtp-pipe" data-route={route} data-fluid={fluid} data-flowing={!!active} fill="none" strokeLinejoin="round" strokeLinecap="round">
      <path d={d} stroke="var(--wtp-pipe-shadow)" strokeWidth={width + 2} transform="translate(2 4)" />
      <path d={d} stroke={edge} strokeWidth={width} />
      <path d={d} stroke={shadow} strokeWidth={width * .85} />
      <path d={d} stroke={body} strokeWidth={width * .58} transform="translate(-1 -1)" />
      <path d={d} stroke={body} strokeOpacity=".45" strokeWidth={width * .12} transform="translate(2 3)" />
      <path d={d} stroke={gloss} strokeWidth={width * .15} transform="translate(-1.8 -2)" />
      {active && <g className="wtp-pipe-motion" data-fluid={fluid} style={{
        '--wtp-flow-period': period,
      } as CSSProperties}>
        <path className="wtp-flow-glass" d={flowPath} strokeWidth={width * .42}/>
        <path className="wtp-flow-streak" d={flowPath} strokeWidth={Math.min(4, width * .28)}/>
        <path className="wtp-flow-beads" d={flowPath} strokeWidth={width * .28}/>
      </g>}
    </g>
  );
}

function Flange({ x, y, vertical = false, size = 1 }: { x: number; y: number; vertical?: boolean; size?: number }) {
  return <g transform={`translate(${x} ${y}) rotate(${vertical ? 90 : 0}) scale(${size})`}>
    <path d="M-5 -12Q0 -15 5 -12V12Q0 15 -5 12Z" fill="var(--wtp-steel)" stroke="#253c48" strokeWidth="1.3"/>
    <path d="M-3 -11V10M2 -11V10" stroke="var(--wtp-metal-glint)" strokeWidth="1.2"/>
    {[-11,10].map(dy=><g key={dy} transform={`translate(0 ${dy})`}>
      <path d="M-8 0H8" stroke="#354652" strokeWidth="2.6"/>
      <path d="M-6 -2V2M6 -2V2" stroke="var(--wtp-metal-glint)" strokeWidth="2"/>
    </g>)}
  </g>;
}

const clarifierOutlet = 'M1040 468H1090Q1110 468 1110 488V538Q1110 558 1130 558H1150';
const dischargePath = 'M1315 815H1480Q1500 815 1500 835V844Q1500 859 1515 859H1560';
const airService = 'M225 666V641H551Q568 641 568 657Q568 670 584 670H1070Q1086 670 1086 654V620H1217V455H1255M1217 620H1255';
const filteredReturn = 'M1615 633V661Q1615 680 1596 680H1210Q1190 680 1190 700V775Q1190 795 1170 795H286Q264 795 264 817V864Q264 877 277 877H310';
const dosePorts = [186,309,434,561,689,814];

function PressureGauge({ x, caption, value }: { x: number; caption: string; value: number | null }) {
  const angle = value === null ? null : -120 + 240 * Math.max(0, Math.min(10, value)) / 10;
  return <g transform={`translate(${x} 718)`} aria-hidden="true">
    <circle r="24" fill="#8099a2" stroke="#3c535e" strokeWidth="2" />
    <circle r="20.5" fill="var(--wtp-dial)" stroke="#c8d7d9" strokeWidth="2" />
    {[-120,-96,-72,-48,-24,0,24,48,72,96,120].map(tick =>
      <path key={tick} d="M0 -15V-19" transform={`rotate(${tick})`} stroke="var(--wtp-dial-ink)" />
    )}
    {angle !== null && <path className="wtp-gauge-needle" d="M-2 3L0 -16L2 3Z" fill="var(--wtp-needle)"
      style={{ transform: `rotate(${angle}deg)` }}/>}
    <circle r="2.5" fill="#3d535d"/>
    <text y="13" textAnchor="middle" fontSize="8" fill="var(--wtp-dial-ink)">{value === null ? '—' : 'bar'}</text>
    <text y="34" textAnchor="middle" fontSize="10" fontWeight="700" fill="var(--wtp-caption)">{caption}</text>
  </g>;
}

export default memo(function WtpPlantDrawing(props: PlantProps) {
  const { activity, clearLevel, backwashLevel, inletTurbidity } = props;
  const { filters, rates, valves } = activity;
  const filterFeeds = filters.map((phase, index) => (phase === 'filter' || phase === 'rinse') &&
    valves.filterInlet[index] !== false && (rates.filterBed[index] ?? 0) > 0);
  const filterFeedRate = filterFeeds.reduce((rate, moving, index) => moving ? rate + (rates.filterBed[index] ?? 0) : rate, 0);
  // Only filtration (never a rinse) supplies the contact chamber.
  const filterOutlets = filterFeeds.map((on,i) => on && filters[i] === 'filter' && valves.filterOutlet[i] !== false);
  const filtering = filterOutlets.some(Boolean);
  const rawMoving = activity.inletFlow ?? filtering;
  const throughContact = activity.contactFlow ?? filtering;
  const id = useId();
  return (
    <svg className="wtp-plant-svg" viewBox="0 0 1672 941" role="img" aria-label="Shahpur water treatment process. Instrument readings are shown on each monitored stage.">
      <defs>
        <linearGradient id={id} x2=".45" y2="1">
          <stop stopColor="var(--wtp-floor-light)"/><stop offset=".5" stopColor="var(--wtp-floor)"/><stop offset="1" stopColor="var(--wtp-floor-far)"/>
        </linearGradient>
        <linearGradient id={`${id}-steel`} x2=".12" y2="1">
          <stop stopColor="var(--wtp-steel-edge)"/><stop offset=".18" stopColor="var(--wtp-metal-glint)"/>
          <stop offset=".4" stopColor="var(--wtp-steel)"/><stop offset=".7" stopColor="var(--wtp-steel-edge)"/>
          <stop offset="1" stopColor="var(--wtp-steel)"/>
        </linearGradient>
        <radialGradient id={`${id}-shadow`}>
          <stop stopColor="var(--wtp-ground-shadow)" stopOpacity=".65"/><stop offset=".62" stopColor="var(--wtp-ground-shadow)" stopOpacity=".32"/>
          <stop offset="1" stopColor="var(--wtp-ground-shadow)" stopOpacity="0"/>
        </radialGradient>
        <pattern id={`${id}-slab`} width="260" height="90" patternUnits="userSpaceOnUse" patternTransform="matrix(1 0 -.55 1 0 0)">
          <path d="M0 90V0H260" stroke="var(--wtp-floor-joint)" opacity=".3" fill="none"/>
          <path d="M2 90V2H260" stroke="var(--wtp-floor-light)" opacity=".55" fill="none"/>
        </pattern>
      </defs>
      <rect width="1672" height="941" fill={`url(#${id})`}/>
      <rect width="1672" height="941" fill={`url(#${id}-slab)`}/>
      {[[484,325,471,24],[1087,329,117,14],[1350,272,154,13],[240,598,180,16],[530,597,66,12],
        [849,622,226,28],[1408,487,171,14],[1408,657,171,14],[197,756,165,14],[730,784,126,12],
        [911,928,245,14],[425,925,152,12],[1365,927,156,12]].map(([cx,cy,rx,ry])=>
        <ellipse key={cx+'-'+cy} cx={cx+8} cy={cy+3} rx={rx} ry={ry} fill={`url(#${id}-shadow)`}/>)}
      <Pipe route="raw-inlet" d="M-12 522H98" fluid="raw" active={rawMoving} rate={rates.inlet ?? filterFeedRate}/>
      <Pipe route="inlet-to-mixer" d="M386 518H480" fluid="raw" active={rawMoving} rate={rates.inlet ?? filterFeedRate}/>
      <Pipe route="mixer-to-clarifier" d="M570 518H644" fluid="mixed" active={rawMoving} rate={rates.inlet ?? filterFeedRate}/>
      <Pipe route="clarifier-outlet" fluid="settled" d={clarifierOutlet} active={filtering} rate={filterFeedRate}/>
      <Pipe route="filter-1-feed" fluid="settled" d="M1150 558V410Q1150 390 1170 390H1260" active={filterFeeds[0]} rate={rates.filterBed[0]}/>
      <Pipe route="filter-2-feed" fluid="settled" d="M1150 558H1260" active={filterFeeds[1]} rate={rates.filterBed[1]}/>
      <Pipe route="backwash-header" fluid="wash" d="M1160 239H1182Q1195 239 1195 226H1495" width={12}/>
      {[1305,1454].map(x => <Pipe key={x} fluid="wash" width={12}
        d={`M${x} 157V146M${x+41} 226V198H${x+14}`} />)}
      <Pipe route="wash-distribution" fluid="wash" width={12} d="M1305 146H1566Q1584 146 1584 161V474Q1584 490 1568 490H1516V534M1584 304H1516V363"
        active={activity.backwashTankOutflow} rate={rates.backwashTankOutflow}/>
      <Pipe route="bypass" d="M1150 558V663Q1150 680 1167 680H1210" fluid="settled" width={10}
        active={activity.bypassFlow && valves.bypass !== false} rate={rates.bypass}/>
      <Pipe route="filter-1-underdrain" fluid="filtered" d="M1543 462H1597Q1615 462 1615 480V633" active={filterOutlets[0]} rate={rates.filterBed[0]}/>
      <Pipe route="filter-2-underdrain" fluid="filtered" d="M1543 633H1615" active={filterOutlets[1]} rate={rates.filterBed[1]}/>
      <Pipe route="contact-inlet" fluid="filtered" d={filteredReturn} active={throughContact} rate={rates.contact ?? filterFeedRate}/>
      {/* Air service is separate from the water route. No inferred filter selection. */}
      <g fill="none" strokeLinejoin="round" data-route="filter-air">
        <path d={airService}
          stroke="var(--wtp-floor-light)" strokeWidth="10"/>
        <path d={airService}
          stroke="#62788d" strokeWidth="6"/>
        <path d={airService}
          stroke="#ebf7ff" strokeWidth="2.5" strokeDasharray="7 5"/>
        {activity.fieldDrives.some(d => d.name === 'Air blower' && d.state === 'Run') &&
          <path d="M225 666V641H551" className="wtp-air-pulses" stroke="#0b4660" strokeWidth="4" strokeDasharray="4 16"/>}
      </g>
      <Pipe route="sludge-withdrawal" d="M684 570V636Q684 655 665 655H446Q424 655 424 678V714Q424 733 443 733H625"
        fluid="sludge" width={12}/>
      <Pipe route="sludge-recirculation" d="M814 730H921V701Q921 685 938 685H964Q981 685 981 658V564"
        fluid="sludge" width={10} active={activity.sludgeFlow && valves.sludge !== false} rate={rates.sludge}/>
      <Pipe route="chlorine-feed" d="M198 797H232Q242 797 242 808V831Q242 839 252 839H339V853"
        fluid="lime" width={6} active={activity.chlorineFeeding} rate={rates.chlorine}/>
      <Pipe route="contact-to-clearwell" d="M550 875H687" active={activity.clearInflow ?? throughContact} rate={rates.clearInflow ?? filterFeedRate}/>
      <Pipe route="cwr-suction" d="M1140 866H1200Q1218 866 1218 884V890H1486" active={activity.outletFlow} rate={rates.outlet}/>
      {[1315,1451].map((x, index) => <g key={x}>
        <Pipe route={`transfer-pump-${index+1}-inlet`} d={`M${x+35} 890V874H${x}`} width={12} active={activity.pumpStates[index] === 'Run' && activity.outletFlow}/>
        <Pipe route={`transfer-pump-${index+1}`} d={`M${x} 848V815`} active={activity.pumpStates[index] === 'Run' && activity.outletFlow}/>
      </g>)}
      <Pipe route="treated-water-outlet" d={dischargePath} active={activity.outletFlow} rate={rates.outlet}/>
      <path d="M1548 844H1615L1633 860L1615 876H1548L1555 860Z" fill="var(--wtp-panel)" stroke="var(--wtp-actuator)" strokeWidth="3"/>
      {[[74,522],[457,518],[621,518],[1063,468],[1176,239],[1160,866],[1530,859],[656,875],[279,877],[1240,390],[1240,558],[1568,462],[1568,633],[1218,680]]
        .map(([x,y])=><Flange x={x} y={y} key={x+'-'+y}/>)}
      {[[1110,526],[1150,422],[1190,748],[1615,522],[1584,258],[1315,833],[1451,833]]
        .map(([x,y])=><Flange x={x} y={y} vertical key={x}/>)}
      {[[37,522],[424,518],[598,518],[1085,468],[1110,498,90],[1150,476,-90],[1196,390],[1196,558],
        [1615,575,90],[1520,680,180],[1330,680,180],[1190,719,90],[1102,795,180],[782,795,180],[490,795,180],
        [264,840,90],[607,875],[1190,866],[1390,815],[1515,859]].map(([x,y,angle=0])=>
          <g key={x+'-'+y} transform={`translate(${x} ${y}) rotate(${angle})`} strokeLinejoin="round" strokeLinecap="round" fill="none">
            <path d="M-8 -5L-2 0L-8 5M1 -5L7 0L1 5" stroke="#163347" strokeWidth="5"/>
            <path d="M-8 -5L-2 0L-8 5M1 -5L7 0L1 5" stroke="white" strokeWidth="2.7"/>
          </g>)}
      <WtpVessels filtering={filtering} activity={activity} clearLevel={clearLevel}/>
      <WtpMachinery activity={activity} backwashLevel={backwashLevel}/>
      {dosePorts.map((x,i) => {
        const elbow = [423,423,447,447,463,463][i];
        const y = 325 + Math.floor(i/2)*8;
        return <Pipe key={x} d={`M${x} 260V${y-13}Q${x} ${y} ${x < elbow ? x+13 : x-13} ${y}H${elbow}V${459-i}H491`}
          route={`dosing-${i + 1}`} active={(rates.dosing[i] ?? 0) > 0} rate={rates.dosing[i]}
          fluid={i<2?'alum':i<4?'lime':'polymer'} width={8}/>;
      })}
      <PressureGauge x={1282} caption="Pump 1" value={props.pressure1}/>
      {props.headerPressure !== null && <PressureGauge x={1368} caption="Header" value={props.headerPressure}/>}
      <PressureGauge x={1454} caption="Pump 2" value={props.pressure2}/>
      {[160,240].map(x=><g key={x} transform={`translate(${x} 438)`}>
        <path d="M0 11V71" stroke="#405963" strokeWidth="4"/><circle r="12" fill="var(--wtp-dial)" stroke="#376181" strokeWidth="4"/>
        {x===240 && inletTurbidity!==null && <path d="M0 2V-8" stroke="var(--wtp-needle)" strokeWidth="2.5" transform={`rotate(${-105+210*Math.max(0,Math.min(100,inletTurbidity))/100})`}/>}
      </g>)}
    </svg>
  );
});
