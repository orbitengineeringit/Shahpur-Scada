import { useTagConnection } from '@/hooks/useTagConnection';
import { readWtpTelemetry } from '@/lib/wtpProcessActivity';
import React, { useState, useEffect, useRef, memo, useCallback, useMemo } from 'react';
import { useScada, TagData } from '@/contexts/ScadaContext';
import { ShahpurSensor } from '@/config/shahpurSensors';
import PtGauge from './instruments/PtGauge';
import LevelBar from './instruments/LevelBar';
import FlowIndicator from './instruments/FlowIndicator';
import ValveIcon from './instruments/ValveIcon';
import KwBar from './instruments/KwBar';
import ChlorineAnalyzer from './instruments/ChlorineAnalyzer';
import PhAnalyzer from './instruments/PhAnalyzer';
import TurbidityAnalyzer from './instruments/TurbidityAnalyzer';
import OhtLevelTank from './instruments/OhtLevelTank';
import WtpLevelTank from './instruments/WtpLevelTank';
import TotalizerDisplay from './instruments/TotalizerDisplay';
import IntakePump from './instruments/IntakePump';
import WtpPump from './instruments/WtpPump';
import TemperatureDisplay from './instruments/TemperatureDisplay';
import LossOfHeadIndicator from './instruments/LossOfHeadIndicator';
import AlarmSettingsModal, { AlarmSettings } from './AlarmSettingsModal';
import SensorTrendModal from './SensorTrendModal';
import { Button } from '@/components/ui/button';
import { TrendingUp } from 'lucide-react';
import { AlarmBellButton } from './AlarmBellButton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface InstrumentCardProps {
  tag: TagData;
  sensor: ShahpurSensor;
  section: 'intake' | 'oht' | 'wtp';
  index: number;
  pumpComponent?: 'intake' | 'wtp';
  filterFeedActive?: boolean;
}

const InstrumentCard: React.FC<InstrumentCardProps> = memo(({ tag, sensor, section, index, pumpComponent, filterFeedActive }) => {
  const { updateTagAlarmSettings } = useScada();
  const [isFlickering, setIsFlickering] = useState(false);
  const [showAlarmSettings, setShowAlarmSettings] = useState(false);
  const [showTrends, setShowTrends] = useState(false);
  const prevValue = useRef(tag.value);
  useEffect(() => {
    if (prevValue.current !== tag.value) {
      setIsFlickering(true);
      const timer = setTimeout(() => setIsFlickering(false), 100);
      prevValue.current = tag.value;
      return () => clearTimeout(timer);
    }
  }, [tag.value]);

  const handleAlarmSave = useCallback((settings: AlarmSettings) => {
    updateTagAlarmSettings(section, tag.id, settings);
  }, [updateTagAlarmSettings, section, tag.id]);

  const hasAlarmConfig = tag.alarmEnabled && (tag.highSetpoint !== undefined || tag.lowSetpoint !== undefined);
  const isDigital = sensor.type === 'digital';
  const isTotalizer = sensor.type === 'totalizer';
  const connection = useTagConnection(tag);
  const hasLiveValue = section === 'wtp'
    ? readWtpTelemetry(tag).value !== null
    : tag.source !== 'simulated' && (connection === 'connected' || connection === 'inactive');
  const shownValue = hasLiveValue ? tag.value : 0;
  const instrumentValue = hasLiveValue ? shownValue : null;
  const filterReadingOnly = tag.id === 'WTP-ROF-FB1' && !filterFeedActive;

  const renderInstrument = () => {
    const showNotInstalled = sensor.notInstalled || tag.notInstalled;
    
    if (showNotInstalled && sensor.instrumentType !== 'kw') {
      return (
        <div className="flex flex-col items-center justify-center text-center gap-2 py-4">
          <div className="w-10 h-10 rounded-full bg-muted/50 flex items-center justify-center">
            <span className="text-lg">🚫</span>
          </div>
          <span className="text-xs font-semibold text-muted-foreground">Device Not Installed</span>
        </div>
      );
    }
    
    if (!hasLiveValue && !showNotInstalled && section !== 'wtp') {
      return <span className="font-mono text-muted-foreground" aria-label="Reading unavailable">—</span>;
    }
    switch (sensor.instrumentType) {
      case 'pt': {
        const isPt5 = tag.id === 'WTP-PT5';
        const ptSize = isPt5 ? 160 : 130;
        return <PtGauge value={instrumentValue} min={tag.min} max={tag.max} unit={tag.unit} label={tag.label} size={ptSize} variant={isPt5 ? 'cwph' : 'default'} />;
      }
      case 'combined_pt':
        // Combined Header Pressure — amber/orange, bigger gauge
        return <PtGauge value={instrumentValue} min={tag.min} max={tag.max} unit={tag.unit} label={tag.label} size={175} variant="combined" />;
      case 'lt':
        if (sensor.id.startsWith('WTP-LOH-')) {
          return <LossOfHeadIndicator value={instrumentValue} label={sensor.label} />;
        }
        if (section === 'oht') {
          return <OhtLevelTank value={shownValue} min={tag.min} max={tag.max} unit={tag.unit} />;
        }
        if (section === 'wtp') {
          const wtpVariant = sensor.id.includes('CW') ? 'clearwater' : 'backwash';
          return <WtpLevelTank value={instrumentValue} min={tag.min} max={tag.max} unit={tag.unit} variant={wtpVariant} />;
        }
        return <LevelBar value={shownValue} min={tag.min} max={tag.max} unit={tag.unit} label={tag.label} />;
      case 'flow': {
        const flowDir = sensor.id?.toLowerCase().includes('in') ? 'inlet' as const
          : sensor.id?.toLowerCase().includes('out') ? 'outlet' as const
          : undefined;
        return <FlowIndicator value={instrumentValue} unit={tag.unit} max={tag.max} direction={flowDir} allowMotion={!filterReadingOnly} />;
      }
      case 'totalizer':
        return <TotalizerDisplay value={instrumentValue} unit={tag.unit} />;
      case 'valve':
        return <ValveIcon isOpen={shownValue > 0.5} />;
      case 'kw':
        return (
          <div className="flex flex-col items-center w-full">
            <KwBar value={shownValue} max={tag.max} unit={tag.unit} />
            {showNotInstalled && (
              <span className="text-[10px] font-semibold text-destructive/70 mt-1">Device Not Installed</span>
            )}
          </div>
        );
      case 'pump':
        if (pumpComponent === 'wtp') {
          return <WtpPump isOn={shownValue > 0.5} label={sensor.label} size={100} />;
        }
        return <IntakePump isOn={shownValue > 0.5} label={sensor.label} size={100} />;
      case 'temperature':
        return <TemperatureDisplay value={shownValue} unit={tag.unit} min={tag.min} max={tag.max} />;
      case 'ph':
        return <PhAnalyzer value={instrumentValue} unit={tag.unit} />;
      case 'turbidity':
        return <TurbidityAnalyzer value={instrumentValue} max={tag.max} unit={tag.unit} />;
      case 'chlorine':
        return <ChlorineAnalyzer value={instrumentValue} max={tag.max} unit={tag.unit} />;
      case 'fcv': {
        const fcvOpen = shownValue > 1;
        return (
          <div className="text-center w-full flex flex-col items-center">
            <div className="relative w-full max-w-[120px] aspect-square mx-auto mb-2">
              <svg viewBox="0 0 64 64" className="w-full h-full drop-shadow-sm">
                {/* Background track */}
                <circle cx="32" cy="32" r="28" fill="none" stroke="hsl(var(--muted))" strokeWidth="5" />
                {/* Active arc */}
                <circle cx="32" cy="32" r="28" fill="none" stroke="hsl(var(--primary))" strokeWidth="5"
                  strokeDasharray={`${(shownValue / 100) * 175.93} 175.93`}
                  strokeLinecap="round" transform="rotate(-90 32 32)" className="transition-all duration-500" />
                {/* Pulsing glow ring when valve is open */}
                {fcvOpen && (
                  <circle cx="32" cy="32" r="28" fill="none" stroke="hsl(var(--primary))" strokeWidth="1.5" opacity="0.3">
                    <animate attributeName="r" values="28;31;28" dur="2s" repeatCount="indefinite" />
                    <animate attributeName="opacity" values="0.3;0.05;0.3" dur="2s" repeatCount="indefinite" />
                  </circle>
                )}
                {/* Flow indicator dots moving along the arc when open */}
                {fcvOpen && (
                  <circle r="2" fill="hsl(var(--primary))" opacity="0.6">
                    <animateMotion dur="2.5s" repeatCount="indefinite"
                      path="M32,4 A28,28 0 0,1 60,32" />
                    <animate attributeName="opacity" values="0;0.7;0" dur="2.5s" repeatCount="indefinite" />
                  </circle>
                )}
                {/* Center value */}
                <text x="32" y="38" textAnchor="middle" className="fill-foreground text-xl font-mono font-bold">{shownValue.toFixed(0)}%</text>
              </svg>
            </div>
            <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">FCV Position</span>
          </div>
        );
      }
      default:
        return (
          <div className="flex items-baseline gap-2">
            <span className={`text-3xl font-mono font-bold scada-value ${isFlickering ? 'value-flicker' : ''}`}>
              {instrumentValue?.toFixed(2) ?? '—'}
            </span>
            <span className="text-xs text-muted-foreground">{tag.unit}</span>
          </div>
        );
    }
  };

  const isPump = sensor.instrumentType === 'pump';

  if (isDigital) {
    return (
      <>
      <button type="button" aria-label={`View trend for ${sensor.label}`} onClick={() => setShowTrends(true)}
        className="premium-card rounded-xl p-3 sm:p-4 relative overflow-visible opacity-0 animate-fade-in flex flex-col h-full"
        style={{ animationDelay: `${index * 40}ms` }}
      >
        <div className="relative z-10 flex flex-col flex-1">
          <div className="flex items-center justify-between mb-1.5 sm:mb-2">
            <div className="min-w-0">
              <span className="block text-[10px] sm:text-xs text-muted-foreground font-medium truncate">{sensor.label}</span>
              {!hasLiveValue && <span className="text-[9px] font-bold uppercase tracking-wide text-destructive">No live data</span>}
            </div>
          </div>
          <div className="flex-1 flex items-center justify-center">
            {renderInstrument()}
          </div>
          <div className="flex items-center gap-1 mt-1">
            <span className="text-[9px] sm:text-[10px] text-muted-foreground font-mono truncate">{tag.timestamp.toLocaleTimeString()}</span>
          </div>
        </div>
      </button>
      {showTrends && <SensorTrendModal open onOpenChange={setShowTrends} tagId={tag.id} label={tag.label} unit={tag.unit} section={section} currentValue={hasLiveValue ? shownValue : undefined} digital />}
      </>
    );
  }

  return (
    <>
      <article
        className="premium-card rounded-xl p-2 sm:p-3 relative overflow-visible cursor-pointer opacity-0 animate-fade-in flex flex-col h-full"
        style={{ animationDelay: `${index * 40}ms` }}
        onClick={() => setShowTrends(true)}
      >
        <div className="relative z-10 flex flex-col flex-1">
          <div className="flex items-center justify-between mb-1.5 sm:mb-2 shrink-0">
            <div className="min-w-0">
              <span className="block text-[10px] sm:text-xs text-muted-foreground font-medium truncate">{sensor.label}</span>
              {filterReadingOnly && shownValue > 0 && (
                <span className="block text-xs font-semibold text-amber-800 dark:text-amber-300">Check ROF · verify intake</span>
              )}
              {connection === 'fault' && (
                <span className="text-[9px] font-bold uppercase text-destructive" role="status">Signal fault</span>
              )}
              {!hasLiveValue && connection !== 'fault' && section !== 'wtp' && (
                <span className="text-[9px] font-bold uppercase tracking-wide text-destructive">No live data</span>
              )}
            </div>
            <div className="flex gap-0 sm:gap-0.5 shrink-0">
              <Tooltip delayDuration={150}>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon" className="h-5 w-5 sm:h-6 sm:w-6 hover:bg-primary/10"
                    onClick={(e) => { e.stopPropagation(); setShowTrends(true); }}>
                    <TrendingUp className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top" className="z-[100]"><p>📈 View Trends</p></TooltipContent>
              </Tooltip>
              <AlarmBellButton 
                hasAlarmConfig={hasAlarmConfig} 
                onClick={(e) => { e.stopPropagation(); setShowAlarmSettings(true); }} 
                className="h-5 w-5 sm:h-6 sm:w-6"
                iconClassName="h-3 w-3"
              />
            </div>
          </div>

          <div className="flex-1 flex items-center justify-center py-0.5 sm:py-1 overflow-hidden">
            {renderInstrument()}
          </div>

          <div className="shrink-0 mt-auto">
            {(tag.highSetpoint !== undefined || tag.lowSetpoint !== undefined) && (
              <div className="flex gap-0.5 sm:gap-1 text-xs mt-1">
                {tag.highSetpoint !== undefined && (
                  <span className={`px-1 sm:px-1.5 py-0.5 rounded-md text-[9px] sm:text-[10px] font-mono ${hasLiveValue && shownValue > tag.highSetpoint ? 'bg-destructive/20 text-destructive' : 'bg-secondary text-muted-foreground'}`}>
                    H:{tag.highSetpoint}
                  </span>
                )}
                {tag.lowSetpoint !== undefined && (
                  <span className={`px-1 sm:px-1.5 py-0.5 rounded-md text-[9px] sm:text-[10px] font-mono ${hasLiveValue && shownValue < tag.lowSetpoint ? 'bg-warning/20 text-warning' : 'bg-secondary text-muted-foreground'}`}>
                    L:{tag.lowSetpoint}
                  </span>
                )}
              </div>
            )}

            {(hasLiveValue || section !== 'wtp') && <div className="flex items-center gap-1 mt-1">
              <span className="text-[9px] sm:text-[10px] text-muted-foreground font-mono truncate">{tag.timestamp.toLocaleTimeString()}</span>
            </div>}
          </div>
        </div>
      </article>

      {showAlarmSettings && (
        <AlarmSettingsModal open={showAlarmSettings} onOpenChange={setShowAlarmSettings}
          tag={tag} section={section} onSave={handleAlarmSave} />
      )}
      {showTrends && (
        <SensorTrendModal open={showTrends} onOpenChange={setShowTrends}
          tagId={tag.id} label={tag.label} unit={tag.unit} section={section}
          highSetpoint={tag.highSetpoint} lowSetpoint={tag.lowSetpoint} digital={sensor.type === 'digital'} currentValue={hasLiveValue ? shownValue : undefined} />
      )}
    </>
  );
}, (prev, next) => {
  return (
    prev.filterFeedActive === next.filterFeedActive &&
    prev.tag.value === next.tag.value &&
    prev.tag.timestamp === next.tag.timestamp &&
    prev.tag.lastDataTime === next.tag.lastDataTime &&
    prev.tag.source === next.tag.source &&
    prev.tag.notInstalled === next.tag.notInstalled &&
    prev.tag.unit === next.tag.unit &&
    prev.tag.highSetpoint === next.tag.highSetpoint &&
    prev.tag.lowSetpoint === next.tag.lowSetpoint &&
    prev.tag.alarmEnabled === next.tag.alarmEnabled &&
    prev.tag.status === next.tag.status &&
    prev.sensor.id === next.sensor.id &&
    prev.section === next.section &&
    prev.index === next.index
  );
});

InstrumentCard.displayName = 'InstrumentCard';

export default InstrumentCard;
