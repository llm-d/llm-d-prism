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

/* eslint-disable no-unused-vars, react-hooks/exhaustive-deps, no-empty, no-self-assign */
/* eslint-disable no-unused-vars, react-hooks/exhaustive-deps, no-empty */
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
    LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
    BarChart, Bar, ReferenceDot, Label
} from 'recharts';

import { Activity, Clock, Zap, AlertCircle, ChevronDown, ChevronUp, FileJson, ExternalLink, Cloud, Loader, Filter, X, Plus, RefreshCw, Database, Check, CheckCircle, RotateCcw, Sun, Moon, Eye, EyeOff, Trash2, Edit2, Share2, MessageCircle, Target, ArrowLeft, Upload, FileClock, BarChart2, ArrowRight } from 'lucide-react';
import { parseJsonEntry, parseLogFile, parseGiqData, normalizeModelName, normalizeHardware, parseLpgLifecycleMetrics, parseLpgRequestLog } from '../utils/dataParser';
import { listFolderRecursive, fetchFileContent, parseDriveMetadata, findFolderByName } from '../utils/googleDrive';
import { defaultState } from '../config/defaultState';

import { CacheManager } from '../utils/cacheManager';
import { QualityParser, normalizeQualityModelName } from '../utils/qualityParser';

import { Button, Badge, EmptyState, Modal, PageHeader, ToggleGroup } from './ui';
import { cn } from '../utils/cn';
import { FilterPanel } from './Dashboard/FilterPanel';
import { UnifiedDataTable } from './Dashboard/UnifiedDataTable';
import { ThroughputCostChart } from './Dashboard/ThroughputCostChart';
import { RunComparisonChart } from './Dashboard/RunComparisonChart';
import { ObservabilityTimeSeriesPanel } from './Dashboard/ObservabilityTimeSeriesPanel';
import DataInspector from './DataInspector';
import { useDashboardState } from '../hooks/useDashboardState';
import { useDashboardData } from '../hooks/useDashboardData';
import { INTEGRATIONS, getBucket, getRatioType, getEffectiveTp, sortBuckets, findParetoPoint, getNodesAndType, getBenchmarkKey, getAcceleratorCount, extractAcceleratorCount } from '../utils/dashboardHelpers';
import { getCanonicalBucketName, dedupeBucketConfigs } from '../utils/bucketUtils';
import { isValidUuid } from '../utils/shareLinkEncoder';
import { parseResultsBundle, getResultsStoreSourceKey } from '../utils/resultsStoreLoader';

const getCleanModelName = (name) => {
    if (!name || typeof name !== 'string') return '';
    return name.replace(/\s*\[.*?\]/g, '').replace(/\s*\(.*?\)/g, '').trim();
};

const USE_CASE_META = {
    "Advanced Customer Support": "(~9k/256)",
    "Chatbot (ShareGPT)": "(~128/128)",
    "Code Completion": "(~512/32)",
    "Deep Research": "(~256/4k)",
    "Multi Agent Large Document Summarization": "(~8k/64)",
    "Text Generation": "(~512/2k)",
    "Text Summarization": "(~1k/128)"
};

const formatContactUrl = (url) => {
    if (!url) return 'https://llm-d.ai/community';
    if (url.includes('@') && !url.startsWith('mailto:') && !url.startsWith('http')) {
        return `mailto:${url}`;
    }
    return url;
};







// Row component moved outside to avoid re-creation on render


// Helper Functions (Moved to Module Scope)

// Match function for portable wildcard keys
const matchesWildcard = (key, pattern) => {
    const kParts = key.split('::');
    const pParts = pattern.split('::');
    if (kParts.length !== pParts.length) return false;
    return pParts.every((p, i) => p === '*' || p === kParts[i]);
};




const MOCK_FALLBACK_DATA_LEGACY = [
    {
        run_id: "Run-1",
        model: "Llama-3-70B",
        hardware: "NVIDIA H100",
        accelerator_count: 8,
        architecture: "Standard TCP",
        latency: { mean: 15.2, p50: 14.8, p99: 18.5 },
        ttft: { mean: 120.5, p50: 118.2 },
        throughput: 2500,
        source: "local",
        backend: "vLLM",
        isl: 512,
        osl: 128,
        timestamp: "2026-03-26T10:00:00Z"
    },
    {
        run_id: "Run-2",
        model: "Llama-3-70B",
        hardware: "NVIDIA H100",
        accelerator_count: 8,
        architecture: "Standard TCP",
        latency: { mean: 18.5, p50: 17.2, p99: 22.1 },
        ttft: { mean: 140.1, p50: 135.5 },
        throughput: 5000,
        source: "local",
        backend: "vLLM",
        isl: 1024,
        osl: 128,
        timestamp: "2026-03-26T10:05:00Z"
    },
    {
        run_id: "Run-3",
        model: "Gemma-2-27B",
        hardware: "NVIDIA A100",
        accelerator_count: 4,
        architecture: "Low Latency",
        latency: { mean: 12.1, p50: 11.5, p99: 14.2 },
        ttft: { mean: 80.2, p50: 78.5 },
        throughput: 8000,
        source: "local",
        backend: "vLLM",
        isl: 512,
        osl: 256,
        timestamp: "2026-03-26T10:10:00Z"
    },
    {
        run_id: "Run-4",
        model: "Gemma-2-27B",
        hardware: "NVIDIA A100",
        accelerator_count: 4,
        architecture: "Low Latency",
        latency: { mean: 14.2, p50: 13.8, p99: 16.5 },
        ttft: { mean: 95.5, p50: 92.1 },
        throughput: 16000,
        source: "local",
        backend: "vLLM",
        isl: 1024,
        osl: 256,
        timestamp: "2026-03-26T10:15:00Z"
    }
];

const Dashboard = ({ mode = 'browser', onNavigateBack, onNavigate, dashboardState: propState, dashboardData: propData }) => {

    const localState = useDashboardState();
    const dashboardState = propState || localState;
    const {
        initialState,
        chartColorMode, setChartColorMode,
        chartMode, setChartMode,
        tputType, setTputType,
        costMode, setCostMode,
        latType, setLatType,
        xQualityMode, setXQualityMode,
        yQualityMode, setYQualityMode,
        lineConnectMode, setLineConnectMode,
        xAxisMax, setXAxisMax,
        showPerChip, setShowPerChip,
        showSelectedOnly, setShowSelectedOnly,
        showPareto, setShowPareto,
        showLabels, setShowLabels,
        showDataLabels, setShowDataLabels,
        isZoomEnabled, setIsZoomEnabled,
        isLogScaleX, setIsLogScaleX,
        zoomDomain, setZoomDomain,
        showDataPanel, setShowDataPanel,
        showFilterPanel,
        isInspectorOpen, setIsInspectorOpen,
        qualityInspectOpen, setQualityInspectOpen,
        selectedBenchmarks, setSelectedBenchmarks,
        baselineBenchmarkKey, setBaselineBenchmarkKey,
        activeFilters, setActiveFilters,
        comparisonViewMode, setComparisonViewMode,
        generateShareUrl
    } = dashboardState;

    const localData = useDashboardData(initialState, dashboardState);
    const dashboardData = propData || localData;
    const {
        data: liveData, setData,
        loading, setLoading,
        isRestoringConnections,
        gcsLoading, setGcsLoading,
        gcsError, setGcsError,
        gcsSuccess, setGcsSuccess,
        lpgLoading, setLpgLoading,
        lpgError, setLpgError,
        lpgPasteText, setLpgPasteText,
        driveLoading, setDriveLoading,
        driveStatus, setDriveStatus,
        driveProgress, setDriveProgress,
        driveError, setDriveError,
        qualityMetrics, setQualityMetrics,
        availableSources, setAvailableSources,
        selectedSources, setSelectedSources,
        bucketConfigs, setBucketConfigs,
        apiConfigs, setApiConfigs,
        gcsProfiles, setGcsProfiles,
        enableLLMDResults, setEnableLLMDResults,
        toasts, setToasts,
        addToast, removeToast,
        siteName, setSiteName,
        contactUrl, setContactUrl,
        fetchConfig, fetchBucketData, fetchGiqData,
        fetchQualityData, fetchLocalData, fetchArchivedData,
        loadAllData, handleLpgFileUpload, handleLpgGcsScan, handleLpgGcsLoad, syncDriveData,
        restoreSampleData, removeSampleData, removeLLMDData,
        newBucketName, setNewBucketName,
        newBucketAlias, setNewBucketAlias,
        connectionType, setConnectionType,
        newProjectId, setNewProjectId,
        newAuthToken, setNewAuthToken,
        showSampleData, setShowSampleData,
        expandedModels, setExpandedModels,
        debugInfo, setDebugInfo,
        API_KEY,
        expandedIntegration, setExpandedIntegration,
        awsBucketConfigs, handleAddAWSBucket, removeAWSBucket,
        brv02Runs, brv02CustomLabels, setBrv02CustomLabels, removeBrv02Run,
        apiError, setApiError, refreshSource,
        handleValidatedUpload,
        submissions, isLoadingSubmissions, loadSubmissions,
        submissionsMap, injectDynamicEntries,
        resultsStoreBackend, configResolved, resultsStoreLoading
    } = dashboardData;

    const fetchedSharedUuidsRef = useRef(new Set());
    const refetchedSharedUuidsRef = useRef(new Set());
    const [isFetchingSharedRuns, setIsFetchingSharedRuns] = useState(false);
    // Shared-run fetches in flight, across effect runs: the effect re-runs whenever `data`
    // changes, so a per-run flag would leave isFetchingSharedRuns stuck on.
    const sharedFetchesInFlight = useRef(0);
    const dashboardMounted = useRef(true);
    useEffect(() => {
        dashboardMounted.current = true;
        return () => { dashboardMounted.current = false; };
    }, []);

    const [activeDashboardTab, setActiveDashboardTab] = useState('charts');
    const [searchTerm, setSearchTerm] = useState('');
    const [kpiFilter, setKpiFilter] = useState(null); // null | 'pareto' | 'verified' | 'staged'

    const data = useMemo(() => {
        if (!liveData || liveData.length === 0) return MOCK_FALLBACK_DATA_LEGACY.map((d, i) => ({ ...d, id: i }));
        return liveData;
    }, [liveData]);

    // Shared State Parsing Logic



    // ... existing state ...
    const [shareToast, setShareToast] = useState(false);
    const [toastMessage, setToastMessage] = useState('');
    const [hoveredDataPoint, setHoveredDataPoint] = useState(null);

    // Helper to generate unique benchmark key
    const [visibleRecommendations, setVisibleRecommendations] = useState(5);

    const chartContainerRef = useRef(null);
    const isFirstLoad = useRef(true);
    const lastMouseRef = useRef(null);
    const [isDragging, setIsDragging] = useState(false);

    // GCS State


    // Persistent State

    const theme = 'light';

    // API KEY Access (Vite vs CRA Compat)
    // Note: User has REACT_APP_ in .env.local but Vite expects VITE_.
    // We can't change user's .env easily without asking, so we might need to rely on
    // them fixing it OR we can try to access it if we defined define in vite.config (which we didn't).
    // Actually, in the screenshot the error explicitly says "Missing Google API Key (REACT_APP_GOOGLE_API_KEY)".
    // This implies the code WAS looking for that.
    // For now, let's try to support both if possible, but mainly we need to use the one that works in Vite.
    // If the user hasn't set VITE_, we might need to ask them to rename it.
    // BUT, we can just ask them to rename it in a Toast if it's missing.


    // Load Local LLM-D Benchmarks (Generated by Script)





    const toggleModelExpansion = (model) => {
        const newExpanded = new Set(expandedModels);
        if (newExpanded.has(model)) {
            newExpanded.delete(model);
        } else {
            newExpanded.add(model);
        }
        setExpandedModels(newExpanded);
    };



    useEffect(() => {
        localStorage.setItem('bucketConfigs', JSON.stringify(dedupeBucketConfigs(bucketConfigs)));
    }, [bucketConfigs]);




    useEffect(() => {
        localStorage.setItem('apiConfigs', JSON.stringify(apiConfigs));
    }, [apiConfigs]);

    // GIQ / API State



    // Deduplication Ref







    // Save connections handled gracefully in useDashboardData.jsx


    // Restore connections on mount



    // Using helpers imported from dashboardHelpers.jsx



    // Extract unique metadata for filters - MUST be at top level to avoid Hook errors






    // Safety Force Load Off after 15s to prevent getting stuck





    // Google Drive Fetching Logic (Milestone 1)

    // Auto-select new models when selectedSources changes
    // Auto-select new models when selectedSources changes - DISABLED to respect user selection
    // useEffect(() => {
    //     const filtered = data.filter(d => selectedSources.has(d.source || 'local'));
    //     const visibleModels = new Set(filtered.map(d => d.model).filter(m => m !== 'Unknown'));
    //     
    //     setSelectedBenchmarks(prev => {
    //         const next = new Set(prev);
    //         if (prev.size === 0) {
    //             return visibleModels;
    //         }
    //         visibleModels.forEach(m => {
    //             if (!prev.has(m)) {
    //                 next.add(m); 
    //             }
    //         });
    //         return next;
    //     });
    // }, [selectedSources, data]);

    const toggleFilter = (category, value) => {
        setShowSelectedOnly(false); // Reset 'show selected only' when user modifies filters
        setActiveFilters(prev => {
            const newSet = new Set(prev[category]);
            if (value === '' || value === undefined) {
                newSet.clear();
            } else {
                if (newSet.has(value)) newSet.delete(value);
                else newSet.add(value);
            }
            return { ...prev, [category]: newSet };
        });
    };

    const selectAllMatchingModels = () => {
        // Get all models that match current filters
        const matchingModels = data.filter(d => {
            const source = d.source || 'local';
            if (!selectedSources.has(source)) return false;

            const rawModel = d.model_name || d.model;
            if (activeFilters.models.size > 0 && !activeFilters.models.has(getCleanModelName(rawModel))) return false;
            if (activeFilters.hardware.size > 0 && !activeFilters.hardware.has(d.hardware)) return false;
            if (activeFilters.precisions.size > 0 && !activeFilters.precisions.has(d.precision)) return false;
            if (activeFilters.isl.size > 0 && !activeFilters.isl.has(getBucket(d.isl))) return false;
            if (activeFilters.osl.size > 0 && !activeFilters.osl.has(getBucket(d.osl))) return false;

            if (activeFilters.ratio.size > 0) {
                const r = getRatioType(d.isl, d.osl);
                if (!activeFilters.ratio.has(r)) return false;
            }

            if (activeFilters.acc_count.size > 0 && !activeFilters.acc_count.has(getAcceleratorCount(d))) return false;
            if (activeFilters.modelServer.size > 0) {
                const ms = d.model_server || d.backend || d.metadata?.model_server || d.metadata?.backend;
                if (!ms || !activeFilters.modelServer.has(ms)) return false;
            }

            return true;
        }).map(d => d.model || d.model_name).filter(Boolean);

        setSelectedBenchmarks(new Set(matchingModels));
    };

    const clearAllSelections = () => {
        setSelectedBenchmarks(new Set());
    };





    const updateSourceData = (sourceKey, newEntries, newProfile, mode = 'replace') => {
        let newData = [];

        // Normalize new entries first
        const normalizedEntries = newEntries.map(e => {
            const hw = normalizeHardware(e.hardware);
            return { ...e, hardware: hw, metadata: { ...e.metadata, hardware: hw } };
        });

        if (mode === 'replace') {
            const cleanData = data.filter(d => d.source !== sourceKey);
            newData = [...cleanData, ...normalizedEntries];
        } else if (mode === 'append') {
            newData = [...data, ...normalizedEntries];
        } else if (mode === 'merge') {
            // For API: Filter out existing entries that match new entries (by some key) or just blindly add unique ones?
            // Simple merge: Exclude exact duplicates based on timestamp+model
            const existingMap = new Set(data.filter(d => d.source === sourceKey).map(d => `${d.model}|${d.timestamp}`));
            const uniqueNew = normalizedEntries.filter(d => !existingMap.has(`${d.model}|${d.timestamp}`));
            newData = [...data, ...uniqueNew];
        }

        // Re-index
        setData(newData.map((d, i) => ({ ...d, id: i })));

        // Update Profile
        // If appending/merging, simply replace the profile object for that source with the updated state passed in
        const cleanProfiles = gcsProfiles.filter(p => `giq:${p.bucketName}` !== sourceKey && `gcs:${p.bucketName}` !== sourceKey);
        setGcsProfiles([...cleanProfiles, newProfile]);
    };

    // Handler for adding a new bucket
    const handleAddBucket = async (alias = null, bucketNameOverride = null) => {
        const nameToUse = bucketNameOverride || newBucketName;
        if (!nameToUse) return;
        const cleanName = getCanonicalBucketName(nameToUse);

        // Check duplicates (by name)
        const exists = bucketConfigs.some(b => getCanonicalBucketName(b) === cleanName);

        if (exists) {
            setGcsError('Bucket already configured.');
            return;
        }

        setGcsLoading(true);
        const result = await fetchBucketData(cleanName);
        setGcsLoading(false);

        if (result.profile.error) {
            setGcsError(result.profile.error);
        } else {
            const cleanAlias = alias ? alias.trim() : null;
            const newEntry = cleanAlias ? { bucket: cleanName, alias: cleanAlias } : cleanName;

            const newConfigs = dedupeBucketConfigs([...bucketConfigs, newEntry]);
            setBucketConfigs(newConfigs);

            // Add to selected sources
            setSelectedSources(prev => new Set([...prev, `gcs:${cleanName}`]));
            setAvailableSources(prev => new Set([...prev, `gcs:${cleanName}`]));

            // Inject alias into profile if needed for UI
            const finalProfile = { ...result.profile, alias: cleanAlias || cleanName, type: 'gcs' };

            updateSourceData(`gcs:${cleanName}`, result.entries, finalProfile);

            // Update models
            const newModels = [...new Set(result.entries.map(d => d.model || d.model_name).filter(Boolean).filter(m => m !== 'Unknown'))];
            setSelectedBenchmarks(prev => {
                const next = new Set(prev);
                if (prev.size === 0 && newModels.length > 0) {
                    const candidate = newModels.find(m => m && typeof m === 'string' && m.toLowerCase().includes('llama')) || newModels[0];
                    if (candidate) {
                        next.add(candidate);
                    }
                }
                return next;
            });

            setNewBucketName('');
            setGcsSuccess(`Added bucket: ${cleanAlias || cleanName}`);
            setTimeout(() => setGcsSuccess(null), 3000);
        }
    };

    const removeBucket = (bucketName) => {
        const cleanTarget = getCanonicalBucketName(bucketName);
        // Check if it's an API config (projectId)
        const apiConfigMatch = apiConfigs.find(c => (typeof c === 'string' ? c : c.projectId) === bucketName);
        if (apiConfigMatch) {
            const newConfigs = apiConfigs.filter(b => (typeof b === 'string' ? b : b.projectId) !== bucketName);
            setApiConfigs(newConfigs);
            const sourceKey = `giq:${bucketName}`;
            // Remove from selected sources
            const newSources = new Set(selectedSources);
            newSources.delete(sourceKey);
            setSelectedSources(newSources);
            setAvailableSources(prev => {
                const n = new Set(prev);
                n.delete(sourceKey);
                return n;
            });
            setData(prev => prev.filter(d => d.source !== sourceKey).map((d, i) => ({ ...d, id: i })));
            setGcsProfiles(prev => prev.filter(p => `giq:${p.bucketName}` !== sourceKey));
        } else {
            // Bucket
            const newConfigs = bucketConfigs.filter(b => getCanonicalBucketName(b) !== cleanTarget);
            setBucketConfigs(newConfigs);

            const sourceKey = `gcs:${cleanTarget}`;
            const newSources = new Set(selectedSources);
            newSources.delete(sourceKey);
            setSelectedSources(newSources);
            setAvailableSources(prev => {
                const n = new Set(prev);
                n.delete(sourceKey);
                return n;
            });

            setData(prev => prev.filter(d => d.source !== sourceKey).map((d, i) => ({ ...d, id: i })));
            setGcsProfiles(prev => prev.filter(p => `gcs:${p.bucketName}` !== sourceKey));
        }
    };


    const handleAddApiSource = async () => {
        if (!newProjectId) return;

        // Remove check for existing project to allow updates/token refresh
        // if (apiConfigs.some(config => (typeof config === 'string' ? config : config.projectId) === newProjectId)) {
        //    setApiError('Project already configured.');
        //    return;
        // }

        const validToken = newAuthToken.trim();
        const projectConfig = { projectId: newProjectId, token: validToken };

        setGcsLoading(true);
        // Pass token to fetchGiqData, force refresh to bypass cache on explicit connect
        const result = await fetchGiqData(newProjectId, validToken, true);
        setGcsLoading(false);

        if (result.profile.error) {
            let errorMsg = result.profile.error;
            if (errorMsg.includes('401')) {
                errorMsg = `API Error 401: Unauthorized. Token may be expired. (Details: ${errorMsg})`;
            }
            setApiError(errorMsg);
        } else {
            // Success
            setApiError(null);

            // Enforce Single Tenant: Replace existing config
            const newConfigs = [projectConfig];
            setApiConfigs(newConfigs);

            // Store token securely (locally) for persistence
            localStorage.setItem(`giq_token_${newProjectId}`, validToken);

            // Update Selected/Available Sources: Remove ANY existing GIQ sources
            const updateSet = (prev) => {
                const next = new Set([...prev]);
                Array.from(next).forEach(s => {
                    if (s.startsWith('giq:')) next.delete(s);
                });
                next.add(`giq:${newProjectId}`);
                return next;
            };

            setSelectedSources(prev => updateSet(prev));
            setAvailableSources(prev => updateSet(prev));

            // Manually update data to ensure atomic replacement of all GIQ data
            const newProfileWithDebug = { ...result.profile, rawResponse: result.rawResponse };

            // Normalize new entries
            const normalizedEntries = result.entries.map(e => {
                const hw = normalizeHardware(e.hardware);
                return { ...e, hardware: hw, metadata: { ...e.metadata, hardware: hw } };
            });

            setData(prevData => {
                // Remove ALL existing GIQ data
                const cleanData = prevData.filter(d => !d.source.startsWith('giq:'));
                return [...cleanData, ...normalizedEntries];
            });

            // Update profiles map
            // setApiProfiles(prev => ({ ...prev, [`giq:${newProjectId}`]: newProfileWithDebug }));

            // Update models
            const newModels = [...new Set(result.entries.map(d => d.model || d.model_name).filter(Boolean).filter(m => m !== 'Unknown'))];
            setSelectedBenchmarks(prev => {
                const next = new Set(prev);
                if (prev.size === 0 && newModels.length > 0) {
                    next.add(newModels[0]);
                }
                return next;
            });

            setNewProjectId('');
            setNewAuthToken(''); // Clear token input
            setGcsSuccess(`Connected: ${result.profile.profileCount} profiles, ${result.entries.length} benchmarks found.`);
            setTimeout(() => setGcsSuccess(null), 5000);
        }
    };


    // ... (rest of the component)

    // Helper to handle chart hover
    const handleChartHover = (state) => {
        if (state && state.activePayload && state.activePayload.length > 0) {
            setHoveredDataPoint(state.activePayload[0].payload);
        } else {
            setHoveredDataPoint(null);
        }
    };



    // ...




    // Calculate summary stats
    const maxThroughput = Math.max(...data.map(d => d.throughput));
    const minLatency = Math.min(...data.map(d => d.latency?.mean).filter(l => (l || 0) > 0));
    const totalRuns = data.length;
    const totalErrors = data.reduce((acc, curr) => acc + curr.error_count, 0);

    // Aggregate error details
    const errorBreakdown = {};
    data.forEach(d => {
        if (d.error_details) {
            Object.entries(d.error_details).forEach(([type, count]) => {
                errorBreakdown[type] = (errorBreakdown[type] || 0) + count;
            });
        }
    });

    // Base data filtered by source only
    const baseData = useMemo(() => {
        return data.filter(d => {
            const source = d.source || 'local';
            return selectedSources.has(source);
        });
    }, [data, selectedSources]);

    // Compute Facet Counts for Dropdowns (Dynamic Filtering)
    const facetCounts = useMemo(() => {
        // We use Sets to count UNIQUE models (configurations) rather than total runs (entries).
        // This ensures the numbers in the dropdowns match the visible rows in the table.
        const tempCounts = {
            models: {},
            hardware: {},
            machines: {},
            precisions: {},
            tp: {},
            isl: {},
            osl: {},
            ratio: {},
            acc_count: {},
            modelServer: {},
            useCase: {},
            servingStack: {},
            optimizations: {},
            origins: {},
            components: {},
            pdRatio: {},
            tags: {}
        };

        const canonicalModelMap = {};
        baseData.forEach(d => {
            const rawModel = d.model_name || d.model;
            if (rawModel) {
                const clean = getCleanModelName(rawModel);
                const cleanLower = clean.toLowerCase();
                if (!canonicalModelMap[cleanLower]) {
                    canonicalModelMap[cleanLower] = clean;
                }
            }
        });

        // Helper to check if item satisfies all active filters EXCEPT the ignored category
        const check = (d, ignoreKey) => {
            if (ignoreKey !== 'models' && activeFilters.models.size > 0) {
                const rawModel = d.model_name || d.model;
                const modelNameLower = getCleanModelName(rawModel).toLowerCase();
                const hasMatch = [...activeFilters.models].some(m => (m || '').toLowerCase() === modelNameLower);
                if (!hasMatch) return false;
            }
            if (ignoreKey !== 'hardware' && activeFilters.hardware.size > 0 && !activeFilters.hardware.has(d.hardware)) return false;
            if (ignoreKey !== 'machines' && activeFilters.machines.size > 0 && !activeFilters.machines.has(d.machine_type)) return false;
            if (ignoreKey !== 'precisions' && activeFilters.precisions.size > 0 && !activeFilters.precisions.has(d.precision)) return false;

            if (ignoreKey !== 'tp' && activeFilters.tp.size > 0) {
                const tp = getEffectiveTp(d);
                if (!tp || !activeFilters.tp.has(tp)) return false;
            }

            if (ignoreKey !== 'isl' && activeFilters.isl.size > 0 && !activeFilters.isl.has(getBucket(d.isl))) return false;
            if (ignoreKey !== 'osl' && activeFilters.osl.size > 0 && !activeFilters.osl.has(getBucket(d.osl))) return false;

            if (ignoreKey !== 'ratio' && activeFilters.ratio.size > 0) {
                const r = getRatioType(d.isl, d.osl);
                if (!activeFilters.ratio.has(r)) return false;
            }

            if (ignoreKey !== 'modelServer' && activeFilters.modelServer.size > 0) {
                const ms = d.model_server || d.backend || d.metadata?.model_server || d.metadata?.backend || 'Unknown';
                if (!activeFilters.modelServer.has(ms)) return false;
            }

            if (ignoreKey !== 'acc_count' && activeFilters.acc_count.size > 0 && !activeFilters.acc_count.has(getAcceleratorCount(d))) return false;

            if (ignoreKey !== 'useCase' && activeFilters.useCase.size > 0 && !activeFilters.useCase.has(d.use_case)) return false;

            if (ignoreKey !== 'servingStack' && activeFilters.servingStack.size > 0) {
                const ss = d.serving_stack || d.metadata?.serving_stack;
                if (!ss || !activeFilters.servingStack.has(ss)) return false;
            }

            if (ignoreKey !== 'optimizations' && activeFilters.optimizations.size > 0) {
                let hasMet = false;
                const isPD = d.architecture === 'disaggregated' || (d.pd_ratio && d.pd_ratio !== 'Aggregated' && d.pd_ratio !== 'N/A' && d.pd_ratio !== 'N/A:N/A');
                if (activeFilters.optimizations.has("P/D Disaggregation") && isPD) hasMet = true;
                if (activeFilters.optimizations.has("Approximate prefix aware routing")) {
                    const ss = d.serving_stack || d.metadata?.serving_stack || '';
                    if (ss.includes('llm-d') && d.source?.startsWith('giq:')) hasMet = true;
                }
                // Handle other optimizations if they have data indicators
                if (!hasMet) return false;
            }

            if (ignoreKey !== 'origins' && activeFilters.origins && activeFilters.origins.size > 0) {
                const origin = d.source_info?.origin || d.source;
                if (!activeFilters.origins.has(origin)) return false;
            }

            if (ignoreKey !== 'components' && activeFilters.components && activeFilters.components.size > 0) {
                const comps = d.components || d.metadata?.components;
                if (!comps || !Array.isArray(comps) || comps.length === 0) return false;
                const hasMatchingComp = comps.some(c => activeFilters.components.has(c));
                if (!hasMatchingComp) return false;
            }

            if (ignoreKey !== 'tags' && activeFilters.tags && activeFilters.tags.size > 0) {
                const tags = d.tags || d.metadata?.tags;
                if (!tags || !Array.isArray(tags) || tags.length === 0) return false;
                const wanted = new Set([...activeFilters.tags].map(t => String(t).toLowerCase()));
                if (!tags.some(t => wanted.has(String(t).toLowerCase()))) return false;
            }

            return true;
        };

        // Helper to add unique model to the set
        const add = (category, key, modelId) => {
            if (!tempCounts[category][key]) {
                tempCounts[category][key] = new Set();
            }
            tempCounts[category][key].add(modelId);
        };

        baseData.forEach(d => {
            const modelId = getBenchmarkKey(d); // Unique identifier for the benchmark config

            if (check(d, 'models')) {
                const rawModel = d.model_name || d.model;
                const cleanLower = getCleanModelName(rawModel).toLowerCase();
                const canonicalName = canonicalModelMap[cleanLower] || getCleanModelName(rawModel);
                add('models', canonicalName, modelId);
            }

            if (check(d, 'hardware')) add('hardware', d.hardware, modelId);

            if (check(d, 'machines')) add('machines', d.machine_type, modelId);

            if (check(d, 'precisions')) add('precisions', d.precision, modelId);

            const tp = getEffectiveTp(d);
            if (tp && check(d, 'tp')) add('tp', tp, modelId);

            const islBucket = getBucket(d.isl);
            if (check(d, 'isl')) add('isl', islBucket, modelId);

            const oslBucket = getBucket(d.osl);
            if (check(d, 'osl')) add('osl', oslBucket, modelId);

            const rType = getRatioType(d.isl, d.osl);
            if (check(d, 'ratio')) add('ratio', rType, modelId);

            if (check(d, 'acc_count')) add('acc_count', getAcceleratorCount(d), modelId);

            const ms = d.model_server || d.backend || d.metadata?.model_server || d.metadata?.backend;
            if (ms && ms !== 'Unknown' && check(d, 'modelServer')) add('modelServer', ms, modelId);

            if (d.use_case && d.use_case !== 'Unknown' && check(d, 'useCase')) add('useCase', d.use_case, modelId);

            const ss = d.serving_stack || d.metadata?.serving_stack;
            if (ss && ss !== 'Unknown' && check(d, 'servingStack')) add('servingStack', ss, modelId);

            // Optimization: Manual Mapping
            if (check(d, 'optimizations')) {
                if (ss && ss.includes('llm-d') && d.source?.startsWith('giq:')) {
                    add('optimizations', "Approximate prefix aware routing", modelId);
                }
                if (d.architecture === 'disaggregated' || (d.pd_ratio && d.pd_ratio !== 'Aggregated' && d.pd_ratio !== 'N/A' && d.pd_ratio !== 'N/A:N/A')) {
                    add('optimizations', "P/D Disaggregation", modelId);
                }
            }

            // P/D Node Ratio
            const pdRatio = d.pd_ratio || d.metadata?.pd_ratio;
            // Ensure it's a valid string and check cross-filters
            if (pdRatio && pdRatio !== 'N/A' && check(d, 'pdRatio')) {
                add('pdRatio', pdRatio, modelId);
            }

            const origin = d.source_info?.origin || d.source;
            if (origin && check(d, 'origins')) {
                add('origins', origin, modelId);
            }

            const comps = d.components || d.metadata?.components || [];
            if (comps.length > 0 && check(d, 'components')) {
                comps.forEach(c => add('components', c, modelId));
            }

            const entryTags = d.tags || d.metadata?.tags || [];
            if (entryTags.length > 0 && check(d, 'tags')) {
                entryTags.forEach(t => add('tags', t, modelId));
            }
        });

        // Convert Sets to counts
        const finalCounts = {
            models: {}, hardware: {}, machines: {}, precisions: {}, tp: {}, isl: {}, osl: {}, ratio: {}, acc_count: {}, modelServer: {}, useCase: {}, servingStack: {}, optimizations: {}, origins: {},
            components: {},
            tags: {},
            pdRatio: tempCounts.pdRatio
        };
        ['models', 'hardware', 'machines', 'precisions', 'tp', 'isl', 'osl', 'ratio', 'acc_count', 'modelServer', 'useCase', 'servingStack', 'optimizations', 'pdRatio', 'origins', 'components', 'tags'].forEach(cat => {
            Object.keys(tempCounts[cat]).forEach(key => {
                finalCounts[cat][key] = tempCounts[cat][key].size;
            });
        });

        console.log('FacetCounts Debug:', finalCounts);
        return finalCounts;
    }, [baseData, activeFilters, getBenchmarkKey]);

    // Filter data by all active filters
    const filteredBySource = useMemo(() => {
        console.log("[Dashboard] recalculating filteredBySource. baseData length:", baseData.length, "activeFilters:", activeFilters);
        const filtered = baseData.filter(d => {
            // Check modal filters
            const rawModel = d.model_name || d.model;
            if (activeFilters.models.size > 0 && !activeFilters.models.has(getCleanModelName(rawModel))) return false;
            if (activeFilters.hardware.size > 0 && !activeFilters.hardware.has(d.hardware)) return false;
            if (activeFilters.machines.size > 0 && !activeFilters.machines.has(d.machine_type)) return false;
            if (activeFilters.precisions.size > 0 && !activeFilters.precisions.has(d.precision)) return false;

            // Check TP filter
            if (activeFilters.tp.size > 0) {
                const tpVal = getEffectiveTp(d);
                if (!tpVal || !activeFilters.tp.has(tpVal)) return false;
            }

            if (activeFilters.isl.size > 0 && !activeFilters.isl.has(getBucket(d.isl))) return false;
            if (activeFilters.osl.size > 0 && !activeFilters.osl.has(getBucket(d.osl))) return false;

            if (activeFilters.ratio.size > 0) {
                const r = getRatioType(d.isl, d.osl);
                if (!activeFilters.ratio.has(r)) return false;
            }

            if (activeFilters.acc_count.size > 0 && !activeFilters.acc_count.has(String(getAcceleratorCount(d)))) return false;

            if (activeFilters.modelServer.size > 0) {
                const ms = d.model_server || d.backend || d.metadata?.model_server || d.metadata?.backend;
                if (!ms || !activeFilters.modelServer.has(ms)) return false;
            }

            if (activeFilters.useCase.size > 0 && !activeFilters.useCase.has(d.use_case)) return false;

            if (activeFilters.servingStack.size > 0) {
                const ss = d.serving_stack || d.metadata?.serving_stack;
                if (!ss || !activeFilters.servingStack.has(ss)) return false;
            }

            if (activeFilters.optimizations.size > 0) {
                let hasMet = false;
                const isPD = d.architecture === 'disaggregated' || (d.pd_ratio && d.pd_ratio !== 'Aggregated' && d.pd_ratio !== 'N/A' && d.pd_ratio !== 'N/A:N/A');
                if (activeFilters.optimizations.has("P/D Disaggregation") && isPD) hasMet = true;
                if (activeFilters.optimizations.has("Approximate prefix aware routing")) {
                    const ss = d.serving_stack || d.metadata?.serving_stack || '';
                    if (ss.includes('llm-d') && d.source?.startsWith('giq:')) hasMet = true;
                }
                if (!hasMet) return false;
            }

            if (activeFilters.pdRatio.size > 0) {
                const ratio = d.pd_ratio || d.metadata?.pd_ratio || 'Aggregated';
                if (!activeFilters.pdRatio.has(ratio)) return false;
            }

            if (activeFilters.components && activeFilters.components.size > 0) {
                const comps = d.components || d.metadata?.components;
                if (!comps || !Array.isArray(comps) || comps.length === 0) return false;
                const hasMatchingComp = comps.some(c => activeFilters.components.has(c));
                if (!hasMatchingComp) return false;
            }

            if (activeFilters.tags && activeFilters.tags.size > 0) {
                const tags = d.tags || d.metadata?.tags;
                if (!tags || !Array.isArray(tags) || tags.length === 0) return false;
                const wanted = new Set([...activeFilters.tags].map(t => String(t).toLowerCase()));
                if (!tags.some(t => wanted.has(String(t).toLowerCase()))) return false;
            }

            if (activeFilters.origins.size > 0) {
                const origin = d.source_info?.origin || d.source;
                if (!activeFilters.origins.has(origin)) return false;
            }

            return true;
        });

        console.log("[Dashboard] filteredBySource result length:", filtered.length);

        return filtered;
    }, [baseData, activeFilters]);

    // Extract unique metadata for filters - Derived from Base Data (Source Filtered Only) to ensure ALL options are visible
    // This allows specific filters (e.g. Model) to match 0 items in other categories (e.g. Hardware) but still be visible.
    const filterOptions = useMemo(() => {
        const options = {
            models: new Set(),
            hardware: new Set(),
            machines: new Set(),
            precisions: new Set(),
            tp: new Set(),
            isl: new Set(),
            osl: new Set(),
            ratio: new Set(),
            acc_count: new Set(),
            modelServer: new Set(),
            useCase: new Set(),
            servingStack: new Set(),
            optimizations: new Set(),
            pdRatio: new Set(),
            origins: new Set(),
            tags: new Set()
        };

        const seenModelsLower = new Set();
        baseData.forEach(d => {
            const rawModel = d.model_name || d.model;
            if (rawModel) {
                const clean = getCleanModelName(rawModel);
                const cleanLower = clean.toLowerCase();
                if (!seenModelsLower.has(cleanLower)) {
                    seenModelsLower.add(cleanLower);
                    options.models.add(clean);
                }
            }
            if (d.hardware && d.hardware !== 'Unknown') {
                options.hardware.add(d.hardware);
                options.acc_count.add(getAcceleratorCount(d));
            }
            // Use model_server if available, fallback to backend, extract from metadata if needed
            const ms = d.model_server || d.backend || d.metadata?.model_server || d.metadata?.backend;
            if (ms && ms !== 'Unknown') options.modelServer.add(ms);

            const ss = d.serving_stack || d.metadata?.serving_stack;
            if (ss && ss !== 'Unknown') options.servingStack.add(ss);

            if (d.machine_type && d.machine_type !== 'Unknown') options.machines.add(d.machine_type);
            if (d.precision && d.precision !== 'Unknown') options.precisions.add(d.precision);

            // Extract TP
            const tpVal = getEffectiveTp(d);
            if (tpVal) options.tp.add(tpVal);

            if (d.isl > 0) options.isl.add(getBucket(d.isl));
            if (d.osl > 0) options.osl.add(getBucket(d.osl));

            if (d.use_case && d.use_case !== 'Unknown') options.useCase.add(d.use_case);

            if (d.isl > 0 && d.osl > 0) {
                options.ratio.add(getRatioType(d.isl, d.osl));
            }

            if (ss && ss.includes('llm-d') && d.source?.startsWith('giq:')) {
                options.optimizations.add("Approximate prefix aware routing");
            }

            // Add P:D Ratio
            const pd = d.pd_ratio || d.metadata?.pd_ratio || 'Aggregated';
            options.pdRatio.add(pd);

            // Extract Origin (Folder/Bucket/Upload Name)
            const origin = d.source_info?.origin || d.source;
            if (origin && origin !== 'Unknown') options.origins.add(origin);

            (d.tags || d.metadata?.tags || []).forEach(t => options.tags.add(t));
        });

        return {
            models: [...options.models].sort(),
            hardware: [...options.hardware].sort(),
            machines: [...options.machines].sort(),
            precisions: [...options.precisions].sort(),
            tp: [...options.tp].sort((a, b) => {
                // Sort TP numerically if possible (e.g. TP1, TP2, TP4)
                const numA = parseInt(a.replace('TP', '')) || 0;
                const numB = parseInt(b.replace('TP', '')) || 0;
                return numA - numB;
            }),
            isl: sortBuckets([...options.isl]),
            osl: sortBuckets([...options.osl]),
            ratio: [...options.ratio].sort(),
            acc_count: [...options.acc_count].sort((a, b) => Number(a) - Number(b)),
            modelServer: [...options.modelServer].sort(),
            useCase: [...options.useCase].sort(),
            servingStack: [...options.servingStack].sort(),
            optimizations: [...options.optimizations].sort(),
            pdRatio: [...options.pdRatio].sort((a, b) => {
                if (a === 'Aggregated') return -1;
                if (b === 'Aggregated') return 1;
                // Parse "P:D" format
                const parse = s => String(s).split(':').map(Number);
                const [pa, da] = parse(a);
                const [pb, db] = parse(b);
                if (isNaN(pa) || isNaN(pb)) return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
                if (pa !== pb) return pa - pb;
                return da - db;
            }),
            origins: [...options.origins].sort(),
            tags: [...options.tags].sort()
        };
    }, [baseData]);

    const allModels = [...new Set(filteredBySource.map(d => d.model || d.model_name).filter(Boolean).filter(m => m !== 'Unknown'))];
    const backends = [...new Set(data.map(d => d.backend).filter(b => b !== 'Unknown'))];

    // Sanitize activeFilters on load to remove stale filters that are not in the dataset
    useEffect(() => {
        // Also wait for the S3 Results Store, which loads independently of `loading`.
        if (loading || resultsStoreLoading || baseData.length === 0) return;

        setActiveFilters(prev => {
            const next = { ...prev };
            let changed = false;

            if (prev.models.size > 0 && filterOptions.models.length > 0) {
                const validModels = new Set();
                const availableModels = new Set(filterOptions.models);
                prev.models.forEach(m => {
                    if (availableModels.has(m)) {
                        validModels.add(m);
                    } else {
                        changed = true;
                    }
                });
                if (changed) {
                    next.models = validModels;
                }
            }
            return changed ? next : prev;
        });
    }, [loading, resultsStoreLoading, baseData, filterOptions.models]);


    // Fetch missing shared runs (e.g. from share links)
    useEffect(() => {
        if (!selectedBenchmarks || selectedBenchmarks.size === 0) return;
        // Wait for /api/config so runs are tagged with the right source key.
        if (!configResolved) return;

        const missingUuids = [];
        selectedBenchmarks.forEach(key => {
            if (typeof key !== 'string') return;
            let uuid = null;
            if (key.startsWith('results-store:')) {
                uuid = key.replace('results-store:', '');
            } else if (key.startsWith('brv02:')) {
                uuid = key.replace('brv02:', '');
            } else if (isValidUuid(key)) {
                uuid = key;
            }

            if (uuid && isValidUuid(uuid) && !fetchedSharedUuidsRef.current.has(uuid)) {
                const exists = (data || []).some(d =>
                    d.run_id === uuid ||
                    (d.source && d.source.endsWith(uuid)) ||
                    (d.benchmarkKey && d.benchmarkKey.includes(uuid))
                );
                if (!exists) {
                    missingUuids.push(uuid);
                }
            }
        });

        if (missingUuids.length === 0) return;

        missingUuids.forEach(u => fetchedSharedUuidsRef.current.add(u));

        sharedFetchesInFlight.current++;
        queueMicrotask(() => {
            if (dashboardMounted.current) {
                setIsFetchingSharedRuns(true);
            }
        });

        const headers = {};
        const token = typeof window !== 'undefined' ? localStorage.getItem('prism_github_access_token') : null;
        if (token) {
            headers['X-Prism-Github-Token'] = token;
        }

        Promise.all(missingUuids.map(async (uuid) => {
            try {
                const res = await fetch(`/api/results/${uuid}`, { headers });
                if (!res.ok) return;

                const jsonPayload = await res.json();
                if (jsonPayload && jsonPayload.entries && Array.isArray(jsonPayload.entries)) {
                    const parsedEntries = parseResultsBundle(jsonPayload, { sourceKey: getResultsStoreSourceKey({ resultsStoreBackend }) });

                    if (parsedEntries.length > 0) {
                        // false: fetched with a token that changed meanwhile, so the (private) run
                        // was not shown. Fetch it again (once) when the effect next runs.
                        if (injectDynamicEntries?.(parsedEntries, { token }) === false) {
                            if (!refetchedSharedUuidsRef.current.has(uuid)) {
                                refetchedSharedUuidsRef.current.add(uuid);
                                fetchedSharedUuidsRef.current.delete(uuid);
                            }
                            return;
                        }
                        if (setSelectedSources) {
                            setSelectedSources(prev => {
                                const next = new Set(prev);
                                for (const pe of parsedEntries) {
                                    if (pe.source) next.add(pe.source);
                                }
                                return next;
                            });
                        }
                    }
                }
            } catch (err) {
                console.warn(`[Dashboard] Failed to fetch shared run ${uuid}:`, err);
            }
        })).finally(() => {
            sharedFetchesInFlight.current--;
            if (dashboardMounted.current && sharedFetchesInFlight.current === 0) {
                setIsFetchingSharedRuns(false);
            }
        });
    }, [selectedBenchmarks, data, injectDynamicEntries, setSelectedSources, resultsStoreBackend, configResolved]);

    // Unified Synchronization & Migration Effect
    // 1. Converts legacy/portable wildcards to concrete keys.
    // 2. Drops invisible/stale selections when filters change.
    // 3. Auto-selects fallback data if nothing matched.
    useEffect(() => {
        const isAnySourceLoading = gcsProfiles.some(p => p.loading);
        console.log("[Sync Effect] Running. loading:", loading, "isRestoringConnections:", isRestoringConnections, "isAnySourceLoading:", isAnySourceLoading, "filteredBySource length:", filteredBySource.length);
        if (loading || resultsStoreLoading || isRestoringConnections || isAnySourceLoading || isFetchingSharedRuns || filteredBySource.length === 0) return;

        const currentKeys = filteredBySource.map(d => getBenchmarkKey(d));
        const validKeys = new Set(currentKeys);

        setSelectedBenchmarks(prev => {
            const next = new Set();
            let changed = false;
            let matchedAny = false;

            prev.forEach(k => {
                if (typeof k === 'string' && k.includes('*')) {
                    // Portable wildcard key — resolve to actual keys
                    const matching = currentKeys.filter(validKey => matchesWildcard(validKey, k));
                    if (matching.length > 0) {
                        matching.forEach(mk => next.add(mk));
                        matchedAny = true;
                        changed = true; // State changed, wildcard replaced
                    } else {
                        // Keep wildcard in state ONLY IF it hasn't matched anything yet
                        next.add(k);
                    }
                } else if (validKeys.has(k)) {
                    // Concrete key is visible
                    next.add(k);
                    matchedAny = true;
                } else {
                    // Stale or invisible key — drop it
                    changed = true;
                    console.log(`[Sync] Dropped invisible or stale selection: ${k}`);
                }
            });

            // Auto-fallback if we had intent but no matches
            const hadIntent = (prev && prev.size > 0);
            if (hadIntent && !matchedAny) {
                console.log("[Sync] Previous intent found but no matches. Auto-selecting first-per-source fallback.");
                const initialSelection = new Set();
                const sourcesInNext = new Set(filteredBySource.map(d => d.source || 'local'));
                sourcesInNext.forEach(src => {
                    const sourceEntries = filteredBySource.filter(d => (d.source || 'local') === src);
                    const sorted = sourceEntries.sort((a, b) => {
                        if (!a.timestamp) return 1;
                        if (!b.timestamp) return -1;
                        return new Date(b.timestamp) - new Date(a.timestamp);
                    });
                    if (sorted.length > 0) initialSelection.add(getBenchmarkKey(sorted[0]));
                });
                if (isFirstLoad.current) isFirstLoad.current = false;
                return initialSelection;
            }

            // Default view initialization: if no selections/intent and no URL/local filters
            if (prev.size === 0 && isFirstLoad.current) {
                isFirstLoad.current = false;

                const hasUrlFilters = Object.keys(initialState || {}).some(key => {
                    const val = initialState[key];
                    if (val instanceof Set) {
                        return val.size > 0;
                    }
                    if (Array.isArray(val)) {
                        return val.length > 0;
                    }
                    return false;
                });

                const hasLocalStorageState = (() => {
                    try {
                        const savedSel = localStorage.getItem('prism_selected_benchmarks');
                        const savedFilt = localStorage.getItem('prism_active_filters');
                        if (savedSel !== null) return true;
                        if (savedFilt !== null) {
                            const parsed = JSON.parse(savedFilt);
                            return Object.values(parsed).some(arr => Array.isArray(arr) && arr.length > 0);
                        }
                        return false;
                    } catch { return false; }
                })();

                if (!hasUrlFilters && !hasLocalStorageState) {
                    const qwenKeys = currentKeys.filter(k => {
                        const parts = k ? k.split('::') : [];
                        if (parts.length > 2 && parts[2]) {
                            const modelLower = parts[2].toLowerCase();
                            return modelLower.includes('qwen3-coder-next') || modelLower.includes('qwen3-code-next');
                        }
                        return false;
                    });
                    if (qwenKeys.length > 0) {
                        return new Set(qwenKeys);
                    }
                }
            }

            if (isFirstLoad.current) isFirstLoad.current = false;
            return changed ? next : prev;
        });
    }, [loading, resultsStoreLoading, isRestoringConnections, gcsProfiles, filteredBySource, getBenchmarkKey, initialState, isFetchingSharedRuns]);

    // Clear baseline if its benchmark is no longer present in the visible
    // dataset (e.g., the user removed an upload or filtered out its source).
    useEffect(() => {
        if (!baselineBenchmarkKey) return;
        if (loading || resultsStoreLoading || isRestoringConnections) return;
        if (filteredBySource.length === 0) return;
        const stillVisible = filteredBySource.some(d => getBenchmarkKey(d) === baselineBenchmarkKey);
        if (!stillVisible) setBaselineBenchmarkKey(null);
    }, [baselineBenchmarkKey, filteredBySource, loading, resultsStoreLoading, isRestoringConnections]);

    // Derive selectedModels for compatibility with Header/components
    const selectedModels = useMemo(() => {
        const models = new Set();
        selectedBenchmarks.forEach(k => {
            if (k.includes('::')) {
                models.add(k.split('::')[2]);
            } else {
                // Find the entry that generated this key to get its model name
                const d = filteredBySource.find(x => getBenchmarkKey(x) === k);
                if (d && (d.model || d.model_name)) {
                    models.add(d.model || d.model_name);
                } else {
                    models.add(k);
                }
            }
        });
        return models;
    }, [selectedBenchmarks, filteredBySource]);

    const deferredXAxisMax = React.useDeferredValue(xAxisMax);

    // Filter data based on selected sources, models (via benchmarks), and x-axis filter
    const filteredData = React.useMemo(() => {
        return filteredBySource
            .filter(d => selectedBenchmarks.has(getBenchmarkKey(d)))
            .filter(d => {
                if (deferredXAxisMax === Infinity) return true;
                if (chartMode === 'tpot') return d.time_per_output_token <= deferredXAxisMax;
                if (chartMode === 'qps') return (d.qps || d.metrics?.request_rate || 0) <= deferredXAxisMax;
                if (chartMode === 'ntpot') return (d.metrics?.ntpot || 0) <= deferredXAxisMax;
                if (chartMode === 'ttft') return (d.metrics?.ttft?.mean || 0) <= deferredXAxisMax;
                if (chartMode === 'itl') return (d.metrics?.itl || 0) <= deferredXAxisMax;
                return (d.latency?.mean || 0) <= deferredXAxisMax;
            });
    }, [filteredBySource, selectedBenchmarks, getBenchmarkKey, deferredXAxisMax, chartMode]);

    const toggleBenchmark = (key) => {
        console.log("[toggleBenchmark] Toggling key:", key);
        const newSelected = new Set(selectedBenchmarks);
        if (newSelected.has(key)) {
            newSelected.delete(key);
            console.log("[toggleBenchmark] Removed key. New size:", newSelected.size);
        } else {
            newSelected.add(key);
            console.log("[toggleBenchmark] Added key. New size:", newSelected.size);
        }
        setSelectedBenchmarks(newSelected);
    };

    const toggleModel = (model) => {
        // Mass toggle all benchmarks for this model
        const keys = filteredBySource
            .filter(d => (d.model || d.model_name) === model)
            .map(d => getBenchmarkKey(d));

        const newSelected = new Set(selectedBenchmarks);
        const allSelected = keys.every(k => newSelected.has(k));

        keys.forEach(k => {
            if (allSelected) newSelected.delete(k);
            else newSelected.add(k);
        });
        setSelectedBenchmarks(newSelected);
    };



    // Calculate per-benchmark stats for the summary table
    // For LPG sources: each source is a distinct benchmark
    // For other sources: group by model (existing behavior)
    // Calculate per-benchmark stats for the summary table
    const benchmarkStats = useMemo(() => {
        const stats = [];
        const groups = new Map();

        // 1. Group data by key using getBenchmarkKey
        filteredBySource.forEach(d => {
            const key = getBenchmarkKey(d);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(d);
        });

        // 2. Process groups
        groups.forEach((groupingData, benchmarkKey) => {
            const model = groupingData[0].model_name || groupingData[0].model;

            const maxTput = Math.max(0, ...groupingData.map(x => Number(x.throughput || 0)).filter(t => !isNaN(t)));
            const minLatEntries = groupingData.map(x => Number(x.latency?.mean || 0)).filter(l => !isNaN(l) && l > 0);
            const minLat = minLatEntries.length > 0 ? Math.min(...minLatEntries) : 0;
            const errCount = groupingData.reduce((acc, curr) => acc + Number(curr.error_count || 0), 0);

            // Get hardware info from the first entry (or look for one with hardware if unavailable)
            const hardware = groupingData.find(x => x.hardware && x.hardware !== 'Unknown' && x.hardware !== 'Unknown Hardware')?.hardware ||
                groupingData.find(x => x.metadata?.hardware && x.metadata.hardware !== 'Unknown' && x.metadata.hardware !== 'Unknown Hardware')?.metadata?.hardware ||
                'Unknown Hardware';

            // Get accelerator count
            const accelerator_count = groupingData.map(getAcceleratorCount).find(c => c > 1) ||
                groupingData.map(getAcceleratorCount).find(c => c > 0) ||
                1;

            const tensor_parallelism = groupingData.find(x => x.tensor_parallelism > 0)?.tensor_parallelism ||
                groupingData.find(x => x.metadata?.tensor_parallelism > 0)?.metadata?.tensor_parallelism ||
                1;

            // node_count: how many nodes based on accelerator_count and per-node TP 
            const node_count = accelerator_count > 1 && tensor_parallelism > 1
                ? Math.max(1, Math.round(accelerator_count / tensor_parallelism))
                : accelerator_count;

            // Get Configuration from first entry if available (for display)
            // Note: Since we grouped by Key, and Key includes configuration for local, all items in group share configuration.
            // We can attach it to the stat object for rendering.
            const rawConfig = groupingData[0].metadata?.configuration || groupingData[0].configuration;
            const configuration = (rawConfig && rawConfig !== 'Unknown') ? rawConfig : '';

            // Get sources and URLs
            const sources = [...new Set(groupingData.map(x => x.source))];
            const sourceLinks = sources.map(source => {
                const sourceEntries = groupingData.filter(x => x.source === source);
                const fileCount = sourceEntries.length;
                const fileNames = [...new Set(sourceEntries.map(x => x.filename || 'unknown'))];

                let url = '#';
                let name = source;

                if (source === 'local') {
                    name = 'Sample';
                    url = '/data.json';

                } else if (source?.startsWith('gcs:')) {
                    const bucketName = source.replace('gcs:', '');
                    name = `gs://${bucketName}`;
                    url = `https://console.cloud.google.com/storage/browser/${bucketName}`;
                } else if (source?.startsWith('giq:')) {
                    const projectName = source.replace('giq:', '');
                    name = `GIQ (${projectName})`;
                    url = `https://console.cloud.google.com/welcome?project=${projectName}`;
                } else if (source?.startsWith('inference-perf:')) {
                    const filename = source.replace('inference-perf:', '');
                    name = filename.length > 30 ? filename.slice(0, 30) + '...' : filename;
                    url = '#';
                }

                return { name, url, fileCount, fileNames };
            });

            const payload = groupingData[0]?.payload;
            const forked_from = payload?.forked_from || groupingData.find(d => d.forked_from)?.forked_from || null;
            const github_author = payload?.github_author || groupingData.find(d => d.github_author)?.github_author || null;

            stats.push({
                benchmarkKey,
                runLabel: payload?.runLabel || groupingData.find(d => d.runLabel)?.runLabel || groupingData[0]?.runLabel || '',
                model,
                configuration, // Explicitly pass configuration
                maxTput,
                minLat,
                errCount,
                hardware,
                accelerator_count,
                tensor_parallelism,
                node_count, // Pre-computed: accelerator_count / tensor_parallelism
                tp: tensor_parallelism,
                sourceLinks,
                payload,
                forked_from,
                github_author,
                // Store reference to the actual data for this benchmark
                // Fix Duplicates & Sort by QPS
                data: (() => {
                    const uniqueMap = new Map();
                    groupingData.forEach(d => {
                        const qps = d.metrics?.request_rate || d.qps || 0;
                        const tput = d.throughput || 0;
                        const lat = d.latency?.mean || 0;
                        const key = `${qps.toFixed(4)}_${tput.toFixed(4)}_${lat.toFixed(4)}`;
                        if (!uniqueMap.has(key)) uniqueMap.set(key, d);
                    });

                    return Array.from(uniqueMap.values()).sort((a, b) => {
                        const qpsA = a.metrics?.request_rate || a.qps || 0;
                        const qpsB = b.metrics?.request_rate || b.qps || 0;
                        return qpsA - qpsB;
                    });
                })()
            });
        });

        return stats;
    }, [filteredBySource, getBenchmarkKey, chartColorMode]);

    // Keep modelStats as an alias for backwards compatibility with other parts of the code
    const modelStats = benchmarkStats;

    // Helper to find "Pareto/Knee" point using Distance to Ideal (Utopia Point)
    // minimizeX: true for Latency/TTFT, false for QPS/Throughput
    // maximizeY: true for Throughput/QPS, false for Latency/TTFT
    const findParetoPoint = (dataset, xKey, yKey, minimizeX, maximizeY) => {
        if (!dataset || dataset.length === 0) return null;

        const xValues = dataset.map(d => {
            const val = d[xKey.split('.')[0]]?.[xKey.split('.')[1]] ?? d[xKey];
            return val;
        });
        const yValues = dataset.map(d => {
            const val = d[yKey.split('.')[0]]?.[yKey.split('.')[1]] ?? d[yKey];
            return val;
        });

        const minX = Math.min(...xValues);
        const maxX = Math.max(...xValues);
        const minY = Math.min(...yValues);
        const maxY = Math.max(...yValues);

        let bestPoint = null;
        let minDistance = Infinity;

        dataset.forEach(d => {
            const xVal = d[xKey.split('.')[0]]?.[xKey.split('.')[1]] ?? d[xKey];
            const yVal = d[yKey.split('.')[0]]?.[yKey.split('.')[1]] ?? d[yKey];

            // Normalize to 0-1
            const normX = (xVal - minX) / (maxX - minX || 1);
            const normY = (yVal - minY) / (maxY - minY || 1);

            // Ideal: X=0 (if min) or 1 (if max), Y=1 (if max) or 0 (if min)
            const targetX = minimizeX ? 0 : 1;
            const targetY = maximizeY ? 1 : 0;

            const distance = Math.sqrt(Math.pow(normX - targetX, 2) + Math.pow(normY - targetY, 2));

            if (distance < minDistance) {
                minDistance = distance;
                bestPoint = { x: xVal, y: yVal, ...d };
            }
        });

        return bestPoint;
    };

    const getParetoFrontier = (dataset, minimizeX, maximizeY) => {
        if (!dataset || dataset.length === 0) return [];

        // Sort by X (primary objective)
        // If minimizing X, sort Ascending. If maximizing X, sort Descending.
        const sorted = [...dataset].sort((a, b) => minimizeX ? a.vx - b.vx : b.vx - a.vx);

        const frontier = [];
        // Track best Y seen so far. 
        // If maximizing Y, anything with Y <= bestY is dominated (since X is already 'worse' or equal due to sort)
        let bestY = maximizeY ? -Infinity : Infinity;

        sorted.forEach(d => {
            const isImprovement = maximizeY ? (d.vy > bestY) : (d.vy < bestY);
            if (isImprovement) {
                frontier.push(d);
                bestY = d.vy;
            }
        });

        return frontier;
    };



    // Check if ANY selected benchmark/model has known chip counts (explicit (xN) format or metadata)
    const canShowPerChip = useMemo(() => {
        if (selectedBenchmarks.size === 0 && selectedModels.size === 0) return false;
        return [...selectedBenchmarks].some(k => {
            const stat = modelStats.find(s => s.benchmarkKey === k);
            return stat && ((stat.accelerator_count && Number(stat.accelerator_count) > 1) || (stat.hardware && extractAcceleratorCount(stat.hardware) > 1));
        }) || [...selectedModels].some(m => {
            const stat = modelStats.find(s => s.model === m);
            // Check if accelerator_count is available (>1) OR if hardware string has (xN) or topology
            return stat && ((stat.accelerator_count && Number(stat.accelerator_count) > 1) || (stat.hardware && extractAcceleratorCount(stat.hardware) > 1));
        });
    }, [selectedBenchmarks, selectedModels, modelStats]);

    // Reset per-chip toggle if not applicable
    useEffect(() => {
        if (!canShowPerChip && showPerChip) {
            setShowPerChip(false);
        }
    }, [canShowPerChip, showPerChip]);

    // Check availability of other metrics
    const metricAvailability = useMemo(() => {
        if (selectedModels.size === 0) return { input: false, total: false, qps: false };
        // Only check successful runs to avoid falsy negatives from failed requests
        // Check if ANY valid run for the selected models has the metric? No, we want consistency.
        // But if we select multiple models, and one is missing input tokens (e.g. generation only), should we disable it for all?
        // Let's use strict logic: All selected models MUST support the metric.
        // Group by model first

        const models = [...selectedModels];
        const hasInput = models.every(m => {
            const mData = filteredBySource.filter(d => (d.model || d.model_name) === m && d.throughput > 0);
            if (mData.length === 0) return true; // No valid data for this model, ignore? Or fail? Let's say pass (neutral)
            return mData.every(d => (d.metrics?.input_tput || 0) > 0);
        });

        const hasTotal = models.every(m => {
            const mData = filteredBySource.filter(d => (d.model || d.model_name) === m && d.throughput > 0);
            if (mData.length === 0) return true;
            return mData.every(d => (d.metrics?.total_tput || 0) > 0);
        });

        const hasQPS = models.every(m => {
            const mData = filteredBySource.filter(d => (d.model || d.model_name) === m && d.throughput > 0);
            if (mData.length === 0) return true;
            return mData.every(d => (d.qps || d.metrics?.request_rate || 0) > 0);
        });

        const hasCost = models.some(m => {
            const mData = filteredBySource.filter(d => (d.model || d.model_name) === m);
            if (mData.length === 0) return false;
            return mData.some(d => d.metrics?.cost && (
                (d.metrics.cost.spot || 0) > 0 ||
                (d.metrics.cost.on_demand || 0) > 0 ||
                (d.metrics.cost.cud_1y || 0) > 0 ||
                (d.metrics.cost.cud_3y || 0) > 0
            ));
        });

        // X-Axis Availability
        const hasNTPOT = models.every(m => {
            const mData = filteredBySource.filter(d => (d.model || d.model_name) === m);
            if (mData.length === 0) return true;
            return mData.some(d => (d.metrics?.ntpot || 0) > 0);
        });

        const hasTTFT = models.every(m => {
            const mData = filteredBySource.filter(d => (d.model || d.model_name) === m);
            if (mData.length === 0) return true;
            return mData.some(d => (d.metrics?.ttft?.mean || 0) > 0);
        });

        const hasITL = models.every(m => {
            const mData = filteredBySource.filter(d => (d.model || d.model_name) === m);
            if (mData.length === 0) return true;
            return mData.some(d => (d.metrics?.itl || 0) > 0);
        });

        const hasTokensPerSec = models.every(m => {
            const mData = filteredBySource.filter(d => (d.model || d.model_name) === m);
            if (mData.length === 0) return true;
            return mData.some(d => (d.tokens_per_second || 0) > 0);
        });

        return { input: hasInput, total: hasTotal, qps: hasQPS, cost: hasCost, ntpot: hasNTPOT, ttft: hasTTFT, itl: hasITL, tokens_per_sec: hasTokensPerSec };
    }, [selectedModels, filteredBySource]);

    // Reset selections if metric becomes unavailable
    useEffect(() => {
        if (!metricAvailability.input && tputType === 'input') setTputType('output');
        if (!metricAvailability.total && tputType === 'total') setTputType('output');
        if (!metricAvailability.qps && tputType === 'qps') setTputType('output');
        if (!metricAvailability.cost && tputType === 'cost') setTputType('output');

        if (!metricAvailability.ntpot && chartMode === 'ntpot') setChartMode('tpot');
        if (!metricAvailability.ttft && chartMode === 'ttft') setChartMode('tpot');
        if (!metricAvailability.tokens_per_sec && chartMode === 'tokens_per_sec') setChartMode('tpot');
        if (!metricAvailability.itl && chartMode === 'itl') setChartMode('tpot');
    }, [metricAvailability, tputType, chartMode]);

    // Auto-Upgrade to NTPOT if available (and currently on default TPOT)
    // Only runs when availability changes to avoid locking user choice
    useEffect(() => {
        if (initialState?.hasExplicitChartMode) return;
        if (metricAvailability.ntpot) {
            setChartMode(prev => prev === 'tpot' ? 'ntpot' : prev);
        }
    }, [metricAvailability.ntpot, initialState?.hasExplicitChartMode]);

    const isInitialModeMount = useRef(true);
    // Reset axis filter and zoom when mode changes
    useEffect(() => {
        if (isInitialModeMount.current) {
            isInitialModeMount.current = false;
            return;
        }
        setXAxisMax(Infinity);
        setZoomDomain(null);
    }, [chartMode, tputType]);

    // eslint-disable-next-line react-hooks/preserve-manual-memoization
    const { hasLocalBenchmarks, shareForbiddenReason } = useMemo(() => {
        if (!selectedBenchmarks || selectedBenchmarks.size === 0) {
            return { hasLocalBenchmarks: false, shareForbiddenReason: null };
        }

        for (const key of selectedBenchmarks) {
            const stat = modelStats.find(s => s.benchmarkKey === key);
            const firstEntry = stat?.data?.[0] || (data || []).find(d => getBenchmarkKey(d) === key);
            const sourceStr = firstEntry?.source || stat?.source || '';

            // 1. Local non-BRV02 sources
            if (
                sourceStr === 'local' ||
                key.startsWith('local::') ||
                key.startsWith('file:') ||
                sourceStr === 'infperf' ||
                sourceStr === 'inference-perf' ||
                sourceStr.startsWith('inference-perf:') ||
                key.startsWith('inference-perf:')
            ) {
                return {
                    hasLocalBenchmarks: true,
                    shareForbiddenReason: 'Local benchmark results cannot be shared yet.'
                };
            }

            // 2. BRV02 benchmarks
            const isBrv02 =
                sourceStr.startsWith('brv02:') ||
                key.startsWith('brv02:') ||
                key.startsWith('results-store:') ||
                firstEntry?.source_info?.type === 'benchmark_report_v02';

            if (isBrv02) {
                const runId =
                    firstEntry?.run_id ||
                    stat?.runId ||
                    (key.startsWith('results-store:') ? key.replace('results-store:', '') : null) ||
                    (sourceStr.startsWith('brv02:') ? sourceStr.replace('brv02:', '') : null) ||
                    (key.startsWith('brv02:') ? key.replace('brv02:', '') : null);

                if (!runId || !isValidUuid(runId)) {
                    return {
                        hasLocalBenchmarks: true,
                        shareForbiddenReason: 'Local benchmark results cannot be shared yet.'
                    };
                }

                const sub = runId && submissionsMap ? submissionsMap[runId] : null;
                const status =
                    sub?.status ||
                    firstEntry?.source_info?.submission_state ||
                    stat?.payload?.submission_state ||
                    (sourceStr.startsWith('brv02:') || key.startsWith('brv02:') ? 'staged' : 'public');

                if (status !== 'public' && status !== 'promoted' && status !== 'unlisted') {
                    return {
                        hasLocalBenchmarks: true,
                        shareForbiddenReason:
                            status === 'staged'
                                ? 'Local benchmark results cannot be shared yet.'
                                : 'Selection contains staged, pending review, or rejected runs. Only public and unlisted benchmarks can be shared.'
                    };
                }
            }
        }

        return { hasLocalBenchmarks: false, shareForbiddenReason: null };
    }, [selectedBenchmarks, modelStats, data, submissionsMap]);

    return (
        <div className="min-h-full bg-slate-950 text-slate-100 flex flex-col font-sans antialiased relative overflow-x-hidden pt-0">
            {/* Toast Stack */}
            <div className="fixed top-20 right-4 z-[100000] flex flex-col gap-2 pointer-events-none">
                {toasts.map(t => (
                    <div key={t.id} className={cn(
                        'pointer-events-auto px-4 py-3 rounded-lg shadow-lg text-white text-sm font-medium transition-all animate-in slide-in-from-right duration-300 flex items-center justify-between gap-4',
                        t.type === 'error' ? 'bg-red-500/90 backdrop-blur' :
                            t.type === 'success' ? 'bg-green-500/90 backdrop-blur' : 'bg-blue-600/90 backdrop-blur'
                    )}>
                        <span>{t.message}</span>
                        <button onClick={() => removeToast(t.id)} className="hover:bg-white/20 rounded-full p-1 opacity-75 hover:opacity-100">
                            <X size={14} />
                        </button>
                    </div>
                ))}
            </div>
            <PageHeader
                kicker="Prism toolkit"
                title={mode === 'manager' ? 'Results store' : 'Benchmark browser'}
                subtitle="Filter, inspect, and compare raw benchmark runs across models, accelerators, and serving engines."
                onNavigateBack={onNavigateBack}
                badge={
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-200 bg-zinc-50 px-2.5 py-0.5 font-mono text-tiny font-medium text-zinc-700">
                        <span className="h-1.5 w-1.5 rounded-full bg-accent-600" />
                        {mode === 'manager' ? 'Results store' : 'Expert mode'}
                    </span>
                }
                actions={
                    <div className="flex flex-wrap items-center gap-2">
                        {mode === 'browser' ? (
                            <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => onNavigate && onNavigate('results-store')}
                            >
                                <Database className="w-3.5 h-3.5 text-accent-600" /> Results store
                            </Button>
                        ) : (
                            <Button
                                variant="primary"
                                size="sm"
                                onClick={() => onNavigate && onNavigate('submit-benchmarks', { intent: 'submit-review' })}
                            >
                                <Upload className="w-3.5 h-3.5" /> Submit benchmarks
                            </Button>
                        )}

                        <a 
                            href={formatContactUrl(contactUrl)} 
                            target="_blank" 
                            rel="noreferrer"
                            className="inline-flex items-center gap-1.5 h-9 px-4 rounded-full border border-zinc-200 bg-white hover:bg-zinc-50 hover:border-zinc-300 text-xs font-medium text-zinc-700 transition-colors no-underline cursor-pointer"
                        >
                            <MessageCircle className="w-3.5 h-3.5 text-zinc-500" /> Contact us
                        </a>

                        <div className="relative group flex">
                            <Button
                                variant="secondary"
                                size="sm"
                                disabled={hasLocalBenchmarks}
                                onClick={() => {
                                    if (hasLocalBenchmarks) return;
                                    const shareUrl = generateShareUrl(bucketConfigs, apiConfigs, selectedSources);
                                    navigator.clipboard.writeText(shareUrl).then(() => {
                                        setShareToast(true);
                                        setToastMessage('Link copied to clipboard!');
                                        setTimeout(() => setShareToast(false), 2000);
                                    }).catch(err => {
                                        setShareToast(true);
                                        setToastMessage('Failed to copy link');
                                        setTimeout(() => setShareToast(false), 2000);
                                    });
                                }}
                                className={cn(
                                    'relative',
                                    hasLocalBenchmarks && 'text-zinc-400 cursor-not-allowed'
                                )}
                            >
                                <Share2 className="w-3.5 h-3.5 text-zinc-500" /> Share link
                                {shareToast && !hasLocalBenchmarks && (
                                    <div className="absolute -bottom-10 right-0 bg-zinc-900 text-white text-xs font-medium px-3 py-1.5 rounded-full shadow-lg z-50 flex items-center whitespace-nowrap">
                                        {toastMessage}
                                    </div>
                                )}
                            </Button>
                            {hasLocalBenchmarks && (
                                <div className="absolute -bottom-10 right-0 bg-zinc-900 text-white text-xs font-medium px-3 py-1.5 rounded-full shadow-lg z-50 flex items-center whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none">
                                    {shareForbiddenReason || 'Local benchmark results cannot be shared yet.'}
                                </div>
                            )}
                        </div>
                    </div>
                }
            />

            <main className="mx-auto w-full max-w-6xl px-4 sm:px-6 py-8 flex flex-col space-y-6 transition-colors duration-200">

                {mode === 'browser' ? (
                    <>
                        {/* Integrated Benchmark Explorer & Staging List */}
                        <div className="mb-2.5">
                            <FilterPanel
                                {...{
                                    showFilterPanel, filterOptions, activeFilters, facetCounts, toggleFilter,
                                    selectedModels, modelStats, filteredBySource, showSelectedOnly, setShowSelectedOnly,
                                    selectedBenchmarks, setSelectedBenchmarks, setActiveFilters, expandedModels,
                                    toggleBenchmark, toggleModelExpansion,
                                    baselineBenchmarkKey, setBaselineBenchmarkKey,
                                    UnifiedDataTable,
                                    brv02Runs, brv02CustomLabels, setBrv02CustomLabels, removeBrv02Run,
                                    setShowDataPanel,
                                    searchTerm, setSearchTerm, kpiFilter, setKpiFilter
                                }}
                            />
                        </div>

                        {selectedBenchmarks.size === 0 ? (
                            <EmptyState
                                className="bg-slate-900/40 border border-slate-800/80 rounded-2xl backdrop-blur-sm mb-4"
                                icon={
                                    <div className="p-3 bg-accent-600/10 border border-accent-600/20 text-accent-700 rounded-full">
                                        <BarChart2 className="w-8 h-8" />
                                    </div>
                                }
                                title="No Benchmarks Selected"
                                message="Select benchmark runs in the explorer table above to begin plotting and comparing throughput, latency, and cost efficiency metrics."
                            />
                        ) : (
                            <div className="space-y-3 mb-4">
                                {/* Top View Switcher Toolbar (Flush and Compact) */}
                                <div className="flex items-center justify-between gap-3 bg-slate-900/50 border border-slate-800/80 rounded-xl px-3.5 py-1.5 flex-wrap">
                                    <div className="flex items-center gap-2">
                                        <span className="label-caps text-slate-400">View Mode:</span>
                                        <ToggleGroup
                                            options={[
                                                { value: 'compare', label: '📊 Run Comparison & System Specs' },
                                                { value: 'scatter', label: '📈 Scatter & Pareto Trade-offs' },
                                                { value: 'both', label: '📑 View Both' },
                                            ]}
                                            value={comparisonViewMode}
                                            onChange={setComparisonViewMode}
                                            className="flex-wrap text-xs"
                                        />
                                    </div>
                                    <div className="text-xs text-slate-400 font-sans">
                                        {selectedBenchmarks.size === 1 ? 'Showing' : 'Comparing'}{' '}
                                        <span className="text-accent-700 font-bold font-mono">{selectedBenchmarks.size}</span>{' '}
                                        selected {selectedBenchmarks.size === 1 ? 'run' : 'runs'}
                                        {baselineBenchmarkKey && <span className="ml-2 text-accent-700 font-semibold">(📌 Baseline active)</span>}
                                    </div>
                                </div>

                                {(comparisonViewMode === 'compare' || comparisonViewMode === 'both') && (
                                    selectedBenchmarks.size >= 2 ? (
                                        <RunComparisonChart
                                            filteredBySource={filteredBySource}
                                            selectedBenchmarks={selectedBenchmarks}
                                            getBenchmarkKey={getBenchmarkKey}
                                            baselineBenchmarkKey={baselineBenchmarkKey}
                                            brv02CustomLabels={brv02CustomLabels}
                                            theme={theme}
                                            bucketConfigs={bucketConfigs}
                                            apiConfigs={apiConfigs}
                                            selectedSources={selectedSources}
                                            generateShareUrl={generateShareUrl}
                                            setBaselineBenchmarkKey={setBaselineBenchmarkKey}
                                            toggleBenchmark={toggleBenchmark}
                                            setSelectedBenchmarks={setSelectedBenchmarks}
                                        />
                                    ) : comparisonViewMode === 'compare' ? (
                                        <div className="rounded-xl border border-slate-800/80 bg-slate-900/40 px-4 py-3 text-xs text-slate-400">
                                            Select 2 or more runs in the explorer above for side-by-side Bar Comparison. Showing Scatter &amp; Pareto for your single selected run:
                                        </div>
                                    ) : null
                                )}

                                {(comparisonViewMode === 'scatter' || comparisonViewMode === 'both' || (comparisonViewMode === 'compare' && selectedBenchmarks.size === 1)) && (
                                    <ThroughputCostChart
                                        {...{
                                            tputType, setTputType, yQualityMode, setYQualityMode, chartMode, setChartMode,
                                            xQualityMode, setXQualityMode, costMode, setCostMode, showPerChip, setShowPerChip,
                                            showLabels, setShowLabels, showDataLabels, setShowDataLabels, showPareto, setShowPareto,
                                            qualityMetrics, allModels, selectedModels, filteredData, getBenchmarkKey, theme,
                                            isZoomEnabled, setIsZoomEnabled, zoomDomain, setZoomDomain, chartContainerRef,
                                            isDragging, setIsDragging, lastMouseRef, chartColorMode, setChartColorMode,
                                            metricAvailability, filteredBySource, xAxisMax, setXAxisMax, setDebugInfo,
                                            isLogScaleX, setIsLogScaleX, setLatType, selectedBenchmarks,
                                            baselineBenchmarkKey, lineConnectMode, setLineConnectMode
                                        }}
                                    />
                                )}

                                <ObservabilityTimeSeriesPanel
                                    filteredBySource={filteredBySource}
                                    selectedBenchmarks={selectedBenchmarks}
                                    getBenchmarkKey={getBenchmarkKey}
                                    brv02CustomLabels={brv02CustomLabels}
                                />
                            </div>
                        )}
                    </>
                ) : (
                    <>
                        {/* Section Header: Results Store */}
                        <div className="mb-4">
                            <h3 className="text-sm font-semibold text-slate-100 uppercase tracking-wider">
                                Results Store & Data Connections
                            </h3>
                            <p className="text-micro text-slate-400 mt-1">
                                Sync remote storage buckets, upload raw benchmark directories, and choose which runs to plot in the active comparison dashboards.
                            </p>
                        </div>

                        {/* Integrated Benchmark Explorer & Staging List */}
                        <div className="space-y-4 mb-4">
                            <FilterPanel
                                {...{
                                    showFilterPanel, filterOptions, activeFilters, facetCounts, toggleFilter,
                                    selectedModels, modelStats, filteredBySource, showSelectedOnly, setShowSelectedOnly,
                                    selectedBenchmarks, setSelectedBenchmarks, setActiveFilters, expandedModels,
                                    toggleBenchmark, toggleModelExpansion,
                                    baselineBenchmarkKey, setBaselineBenchmarkKey,
                                    UnifiedDataTable,
                                    brv02Runs, brv02CustomLabels, setBrv02CustomLabels, removeBrv02Run,
                                    setShowDataPanel,
                                    submissions, isLoadingSubmissions, loadSubmissions,
                                    searchTerm, setSearchTerm, kpiFilter, setKpiFilter
                                }}
                            />
                        </div>
                    </>
                )}






                {/* Debug Info Modal */}
                {debugInfo && (
                    <Modal
                        isOpen
                        onClose={() => setDebugInfo(null)}
                        closeOnEscape={false}
                        title={debugInfo.title}
                        size="xl"
                        closeOnBackdrop={false}
                        footer={
                            <Button variant="secondary" size="md" onClick={() => setDebugInfo(null)}>
                                Close
                            </Button>
                        }
                    >
                        {debugInfo.url && (
                            <div className="flex items-center gap-2 mb-3">
                                <span className="text-xs text-slate-400">Source:</span>
                                <a
                                    href={debugInfo.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-xs text-blue-400 hover:text-blue-300 underline truncate"
                                >
                                    {debugInfo.url}
                                </a>
                                <ExternalLink size={10} className="text-slate-500" />
                            </div>
                        )}
                        <div className="bg-slate-950 rounded-lg overflow-auto">
                            <pre className="text-xs font-mono text-green-400 p-4 whitespace-pre-wrap">
                                {debugInfo.content}
                            </pre>
                        </div>
                    </Modal>
                )}

                {/* Debug Data Inspector */}
                <DataInspector
                    data={data}
                    qualityMetrics={qualityMetrics}
                    isOpen={isInspectorOpen}
                    onClose={() => setIsInspectorOpen(false)}
                />


                {/* Application Layer */}

            </main>


        </div>

    );
};




export default Dashboard;
