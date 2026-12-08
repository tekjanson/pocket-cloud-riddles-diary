"use strict";

const {
  GRAPH_VERSION,
  NODE_TYPES,
  EDGE_TYPES,
  SAFETY_LEVELS,
  CRITICAL_PLUG_IDS,
  schemaRegistry,
  slugify,
  isCriticalDeviceTarget,
} = require("./schema");
const { BUILTIN_ACTIONS } = require("./builtin-actions");
const { KnowledgeGraphStore } = require("./graph-store");
const { syncKnowledgeGraph } = require("./sync");
const { runInferenceEngine } = require("./inference");
const { exportGraph } = require("./exporters");
const { collectorRegistry } = require("./collectors");
const { createSqliteIndex } = require("./sqlite-index");
const semantic = require("./semantic");

module.exports = {
  GRAPH_VERSION,
  NODE_TYPES,
  EDGE_TYPES,
  SAFETY_LEVELS,
  CRITICAL_PLUG_IDS,
  BUILTIN_ACTIONS,
  KnowledgeGraphStore,
  syncKnowledgeGraph,
  runInferenceEngine,
  slugify,
  isCriticalDeviceTarget,
  standards: {
    schemaRegistry,
    exportGraph,
    collectorRegistry,
    createSqliteIndex,
    semantic,
  },
};
