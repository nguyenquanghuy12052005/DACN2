'use strict';

function auditPartitionOverlap(rows, features) {
  const seen = new Map();
  const examples = [];
  let repeatedRows = 0;
  for (const row of rows) {
    const key = features.map(feature => row[feature]).join(',');
    const first = seen.get(key);
    if (!first) {
      seen.set(key, row);
    } else if (first.partition !== row.partition) {
      repeatedRows++;
      if (examples.length < 10) {
        const location = ({partition, session_id, window_start}) => ({partition, session_id, window_start});
        examples.push({first:location(first), other:location(row)});
      }
    }
  }
  return {repeated_rows:repeatedRows, examples};
}

// Use one index per partition. Each exact vector stores a mask of observed labels.
function auditFeatureOverlap(rows, partitions, features, labels) {
  const report = {};
  const issues = [];
  const legitimate = (1 << labels.indexOf('Normal')) | (1 << labels.indexOf('Flash_Crowd'));
  for (const part of partitions) {
    const vectors = new Map();
    const key = row => features.map(feature => row[feature]).join(',');
    const byClass = Object.fromEntries(labels.map(label => [label, {
      rows:0, shared_with_other_label:0, shared_with_legitimate:0, examples:[],
    }]));
    const bits = Object.fromEntries(labels.map((label, index) => [label, 1 << index]));
    for (const row of rows) {
      if (row.partition !== part) continue;
      const signature = key(row);
      vectors.set(signature, (vectors.get(signature) ?? 0) | bits[row.window_label]);
    }
    for (const row of rows) {
      if (row.partition !== part) continue;
      const stats = byClass[row.window_label];
      const others = vectors.get(key(row)) & ~bits[row.window_label];
      stats.rows++;
      if (!others) continue;
      stats.shared_with_other_label++;
      if (others & legitimate) stats.shared_with_legitimate++;
      if (stats.examples.length < 3) stats.examples.push({
        session_id:row.session_id, window_start:row.window_start,
        other_labels:labels.filter(label => others & bits[label]),
      });
    }
    report[part] = {unique_vectors:vectors.size, by_class:byClass};
    for (const label of ['Pure_L7_DDoS', 'Mixed_Traffic']) {
      const stats = byClass[label];
      if (stats.rows && stats.shared_with_legitimate === stats.rows)
        issues.push(`${part}: all ${label} vectors match legitimate traffic`);
    }
  }
  return {partitions:report, issues};
}

module.exports = {auditFeatureOverlap, auditPartitionOverlap};
