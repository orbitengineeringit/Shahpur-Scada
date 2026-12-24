import orbitSwirl from '@/assets/orbit-swirl.png';

export default function OrbitCredit({ login = false }: { login?: boolean }) {
  return (
    <div className={`flex shrink-0 items-center gap-2 text-left whitespace-nowrap lg:gap-3 ${login ? 'justify-center text-slate-800' : 'text-slate-800 dark:text-slate-100'}`}>
      <div aria-hidden="true" className="flex flex-col items-center">
        <img src={orbitSwirl} alt="" loading="eager" className="h-[17px] w-[29px] object-contain lg:h-7 lg:w-[42px]" />
        <span className="font-bold text-[7px] lg:text-[10px] leading-none tracking-wide text-cyan-500">ORBIT</span>
      </div>
      <div className="flex flex-col gap-0.5 leading-tight">
        <span className={`text-[9px] lg:text-xs font-medium text-slate-500 ${login ? '' : 'dark:text-slate-400'}`}>Powered By</span>
        <span className="text-[10px] lg:text-sm font-bold">Orbit Engineering Solutions</span>
      </div>
    </div>
  );
}
