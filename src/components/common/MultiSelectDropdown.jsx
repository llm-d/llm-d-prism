// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import React, { useState, useRef, useEffect } from 'react';
import { ChevronDown, Check } from 'lucide-react';
import { cn } from '../../utils/cn';

export const MultiSelectDropdown = ({ 
    label, 
    options, 
    selected = new Set(), 
    onChange, 
    counts, 
    formatLabel, 
    labelSuffix,
    emptyLabel = 'All',
    clearLabel,
    buttonClassName,
    menuClassName,
    showSelectedNames = false
}) => {
    const [isOpen, setIsOpen] = useState(false);
    const containerRef = useRef(null);

    useEffect(() => {
        const handleClickOutside = (event) => {
            if (containerRef.current && !containerRef.current.contains(event.target)) {
                setIsOpen(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const safeSelected = selected instanceof Set ? selected : new Set(selected || []);
    const selectedCount = safeSelected.size;

    let displaySelectedText = emptyLabel;
    if (selectedCount > 0) {
        if (showSelectedNames) {
            displaySelectedText = [...safeSelected].map(opt => (formatLabel ? formatLabel(opt) : opt)).join(', ');
        } else {
            displaySelectedText = `${selectedCount} selected`;
        }
    }
    
    return (
        <div className="relative" ref={containerRef}>
            <button 
                type="button"
                onClick={() => setIsOpen(!isOpen)}
                className={cn(
                    'w-full bg-slate-950 border border-slate-800/40 text-slate-300 text-xs rounded-xl px-3 py-2 flex items-center justify-between hover:border-slate-700/45 hover:bg-slate-900 transition-all duration-200',
                    buttonClassName
                )}
                title={`${label ? `${label}: ` : ''}${selectedCount > 0 ? [...safeSelected].map(x => (formatLabel ? formatLabel(x) : x)).join(', ') : emptyLabel}`}
            >
                <div className="flex items-center gap-2 truncate pr-2">
                    {label && <span className="font-semibold text-slate-500">{label}</span>}
                    {labelSuffix}
                    <span className="truncate text-slate-200">
                        {displaySelectedText}
                    </span>
                </div>
                <ChevronDown size={12} className={cn('text-slate-500 transition-transform duration-350', isOpen ? 'rotate-180 text-accent-700' : '')} />
            </button>

            {isOpen && (
                <div className={cn(
                    'absolute top-full left-0 mt-2 w-64 max-h-80 overflow-y-auto bg-slate-950/95 border border-slate-800/40 rounded-xl shadow-2xl z-[100] p-2.5 space-y-1.5 backdrop-blur-md',
                    menuClassName
                )}>
                    <div 
                        className={cn('flex items-center gap-2 px-2.5 py-2 rounded-lg cursor-pointer hover:bg-slate-800/80 transition-all', selectedCount === 0 ? 'bg-accent-600/10 text-accent-700 font-semibold' : 'text-slate-300 hover:text-slate-200')}
                        onClick={() => { onChange(''); setIsOpen(false); }}
                    >
                         <div className={cn('w-3.5 h-3.5 rounded border flex items-center justify-center transition-colors', selectedCount === 0 ? 'bg-accent-600 border-accent-600 text-white' : 'border-slate-800/40 bg-slate-950')}>
                            {selectedCount === 0 && <Check size={10} className="text-white" strokeWidth={3} />}
                         </div>
                         <span className="text-xs">{clearLabel || (label ? `All ${label}` : 'All')}</span>
                         {counts && <span className="text-tiny text-slate-500 ml-auto font-mono">{options.length}</span>}
                    </div>
                    
                    <div className="h-px bg-slate-800/30 my-1.5 mx-1" />

                    {options.map(opt => {
                        const count = (counts && counts[opt]) || 0;
                        const isSelected = safeSelected.has(opt);
                        return (
                            <div 
                                key={opt} 
                                className={cn('flex items-center gap-2 px-2.5 py-2 rounded-lg cursor-pointer transition-all', counts && count === 0 ? 'opacity-45 hover:bg-slate-800/30' : 'hover:bg-slate-800/80', isSelected ? 'bg-accent-600/10 text-accent-700 font-semibold' : 'text-slate-300 hover:text-slate-200')}
                                onClick={() => onChange(opt)}
                                title={formatLabel ? formatLabel(opt) : opt}
                            >
                                 <div className={cn('w-3.5 h-3.5 rounded border flex items-center justify-center transition-colors', isSelected ? 'bg-accent-600 border-accent-600 text-white' : 'border-slate-800/40 bg-slate-950')}>
                                    {isSelected && <Check size={10} className="text-white" strokeWidth={3} />}
                                 </div>
                                 <span className={cn('text-xs truncate flex-1', isSelected ? 'text-accent-700 font-semibold' : 'text-slate-300')}>
                                     {formatLabel ? formatLabel(opt) : opt}
                                 </span>
                                 {counts && <span className="text-tiny text-slate-500 dark:text-slate-400 font-mono ml-auto">{count}</span>}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
};
