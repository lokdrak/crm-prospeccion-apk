import {
  getAllLeads, saveLead, deleteLead, enrollLeadsInCampaign, updateLeadRubro,
  updateLeadEnrichFields, updateLeadCampaignStage, applyLeadWhatsAppOutcome,
  applyLeadChannelTouch, applyLeadTriageOutcome, addTagToLead, removeTagFromLead,
  toggleInterestTag, addQuickNoteToLead, removeQuickNoteFromLead, updateLeadReminder,
  updateLeadSuggestedMessage, syncAllTagLabels, renameInterestTagAcrossLeads,
  removeInterestTagAcrossLeads, bulkAssignTagByStatuses, normalizePhone, normalizeInstagram
} from './db-service.js';
import { normalizeScore, normalizeContactMethod, normalizeRubro, isDuplicateNote } from './lead-enrich-schema.js';
import {
  getActiveCampaignId, setActiveCampaign, setCampaignStatus, createCampaign,
  addTemplate, updateTemplate, deleteTemplate
} from './template-service.js';
import {
  getInterestTagsCatalog, addInterestTagDefinition,
  updateInterestTagDefinition, deleteInterestTagDefinition
} from './phase-engine.js';
import {
  getActiveWaLine, setActiveWaLine, incrementWaLineUsage, incrementDailyChannel
} from './channel-service.js';

function buildLookup(leads) {
  const byId = new Map();
  const byPhone = new Map();
  const byInstagram = new Map();
  (Array.isArray(leads) ? leads : []).forEach((lead) => {
    if (!lead || !lead.id) { return; }
    byId.set(String(lead.id), lead);
    const phone = normalizePhone(lead.phone);
    if (phone && !byPhone.has(phone)) { byPhone.set(phone, lead); }
    const ig = normalizeInstagram(lead.instagram);
    if (ig && !byInstagram.has(ig)) { byInstagram.set(ig, lead); }
  });
  return { byId, byPhone, byInstagram };
}

function findLead(cmd, lookup) {
  if (!cmd || typeof cmd !== 'object') { return null; }
  const targetId = cmd.leadId || cmd.id;
  if (targetId && lookup.byId.has(String(targetId))) {
    return lookup.byId.get(String(targetId));
  }
  const phone = normalizePhone(cmd.phone || cmd.telefono || '');
  if (phone && lookup.byPhone.has(phone)) {
    return lookup.byPhone.get(phone);
  }
  const ig = normalizeInstagram(cmd.instagram || cmd.ig || '');
  if (ig && lookup.byInstagram.has(ig)) {
    return lookup.byInstagram.get(ig);
  }
  return null;
}

function requireLead(cmd, lookup) {
  const lead = findLead(cmd, lookup);
  if (!lead) {
    throw new Error('Contacto no encontrado para la acción.');
  }
  return lead;
}

function resolveInterestTag(rawTag) {
  if (!rawTag) { return null; }
  if (typeof rawTag === 'object' && rawTag.id) {
    return { id: String(rawTag.id), label: String(rawTag.label || rawTag.id).trim() };
  }
  const needle = String(rawTag).trim();
  if (!needle) { return null; }
  const lower = needle.toLowerCase();
  const found = getInterestTagsCatalog().find(
    (t) => t.id.toLowerCase() === lower || t.label.toLowerCase() === lower
  );
  if (found) { return { id: found.id, label: found.label }; }
  return { id: 'int_' + lower.replace(/[^a-z0-9]+/g, '_'), label: needle };
}

async function applyUpsertTagsAndNotes(leadId, cid, cmd, existingState) {
  if (Array.isArray(cmd.interestTags)) {
    const existingIds = new Set(existingState && Array.isArray(existingState.interestTags) ? existingState.interestTags.map((t) => t.id) : []);
    for (let i = 0; i < cmd.interestTags.length; i += 1) {
      const tagObj = resolveInterestTag(cmd.interestTags[i]);
      if (tagObj && !existingIds.has(tagObj.id)) {
        await toggleInterestTag(leadId, cid, tagObj);
        existingIds.add(tagObj.id);
      }
    }
  }
  const notes = [];
  if (cmd.note && String(cmd.note).trim()) { notes.push(String(cmd.note).trim()); }
  if (Array.isArray(cmd.quickNotes)) {
    cmd.quickNotes.forEach((n) => {
      const txt = n && typeof n === 'object' ? n.text : n;
      if (txt && String(txt).trim()) { notes.push(String(txt).trim()); }
    });
  }
  const existingNotes = existingState && Array.isArray(existingState.quickNotes) ? existingState.quickNotes.slice() : [];
  for (let i = 0; i < notes.length; i += 1) {
    if (!isDuplicateNote(existingNotes, notes[i])) {
      await addQuickNoteToLead(leadId, cid, notes[i]);
      existingNotes.unshift({ text: notes[i] });
    }
  }
}

async function handleLeadAction(type, cmd, ctx) {
  const cid = cmd.campaignId ? String(cmd.campaignId) : getActiveCampaignId();

  if (type === 'upsert_lead') {
    const existing = findLead(cmd, ctx.lookup);
    const rawBase = cmd.baseNotes !== undefined ? String(cmd.baseNotes) : (cmd.guion || cmd.script || '');
    const rawMsg = cmd.suggestedMessage !== undefined ? String(cmd.suggestedMessage) : rawBase;
    if (!existing) {
      const res = await saveLead({
        name: cmd.name || cmd.nombre || cmd.phone || cmd.instagram || 'Sin nombre',
        phone: cmd.phone || cmd.telefono || '',
        instagram: cmd.instagram || cmd.ig || '',
        rubro: normalizeRubro(cmd.rubro),
        stage: cmd.stage || 'nuevo',
        score: normalizeScore(cmd.score),
        contactMethod: normalizeContactMethod(cmd.contactMethod || cmd.contact_method),
        baseNotes: rawBase || rawMsg,
        suggestedMessage: rawMsg || rawBase,
        campaignId: cid
      });
      if (cmd.reminderAt !== undefined || cmd.reminderReason !== undefined) {
        await updateLeadReminder(res.id, cid, cmd.reminderAt || '', cmd.reminderReason || '');
      }
      await applyUpsertTagsAndNotes(res.id, cid, cmd, null);
      ctx.needsReload = true;
      return { leadId: res.id, added: 1 };
    }
    const cs = existing.campaignStates && existing.campaignStates[cid] ? existing.campaignStates[cid] : null;
    if (cmd.stage || cmd.saleAmount !== undefined) {
      await updateLeadCampaignStage(existing.id, cid, cmd.stage || (cs ? cs.stage : 'nuevo'), {
        saleAmount: cmd.saleAmount, isMetaBot: cmd.isMetaBot
      });
    }
    const patch = {};
    if (cmd.rubro !== undefined) { patch.rubro = normalizeRubro(cmd.rubro); }
    if (cmd.instagram !== undefined || cmd.ig !== undefined) { patch.instagram = normalizeInstagram(cmd.instagram || cmd.ig); }
    if (cmd.score !== undefined) { patch.score = normalizeScore(cmd.score); }
    if (cmd.contactMethod !== undefined || cmd.contact_method !== undefined) { patch.contactMethod = normalizeContactMethod(cmd.contactMethod || cmd.contact_method); }
    if (rawBase || cmd.suggestedMessage !== undefined) { patch.baseNotes = rawBase || rawMsg; }
    if (Object.keys(patch).length > 0) { await updateLeadEnrichFields(existing.id, cid, patch); }
    if (cmd.suggestedMessage !== undefined || rawBase) { await updateLeadSuggestedMessage(existing.id, cid, rawMsg || rawBase); }
    if (cmd.reminderAt !== undefined || cmd.reminderReason !== undefined) {
      await updateLeadReminder(existing.id, cid, cmd.reminderAt !== undefined ? cmd.reminderAt : (cs ? cs.reminderAt : ''), cmd.reminderReason !== undefined ? cmd.reminderReason : (cs ? cs.reminderReason : ''));
    }
    await applyUpsertTagsAndNotes(existing.id, cid, cmd, cs);
    return { leadId: existing.id, updated: 1 };
  }

  if (type === 'create_lead') {
    const res = await saveLead({
      name: cmd.name || cmd.nombre || '',
      phone: cmd.phone || cmd.telefono || '',
      instagram: cmd.instagram || cmd.ig || '',
      rubro: normalizeRubro(cmd.rubro),
      stage: cmd.stage || 'nuevo',
      score: normalizeScore(cmd.score),
      contactMethod: normalizeContactMethod(cmd.contactMethod || cmd.contact_method),
      baseNotes: cmd.baseNotes || cmd.guion || cmd.script || '',
      suggestedMessage: cmd.suggestedMessage || '',
      campaignId: cid
    }, { skipDuplicate: Boolean(cmd.skipDuplicate) });
    ctx.needsReload = true;
    return res && res.skipped ? { skipped: true } : { leadId: res.id, added: 1 };
  }

  if (type === 'bulk_delete_leads') {
    const ids = Array.isArray(cmd.ids) ? cmd.ids.map(String) : [];
    const targetSet = new Set(ids);
    let deleted = 0;
    const all = await getAllLeads();
    for (let i = 0; i < all.length; i += 1) {
      const item = all[i];
      const cs = item.campaignStates && item.campaignStates[cid] ? item.campaignStates[cid] : null;
      const matchId = targetSet.size > 0 && targetSet.has(String(item.id));
      const matchStage = cmd.stage && cs && cs.stage === String(cmd.stage);
      const matchRubro = cmd.rubro && item.rubro === normalizeRubro(cmd.rubro);
      if (matchId || (targetSet.size === 0 && (matchStage || matchRubro))) {
        await deleteLead(item.id);
        deleted += 1;
      }
    }
    ctx.needsReload = true;
    return { deleted };
  }

  const lead = requireLead(cmd, ctx.lookup);

  if (type === 'update_lead_identity') {
    await saveLead({
      id: lead.id,
      campaignId: cid,
      name: cmd.name !== undefined ? String(cmd.name) : lead.name,
      phone: cmd.phone !== undefined ? String(cmd.phone) : lead.phone,
      instagram: cmd.instagram !== undefined ? String(cmd.instagram) : lead.instagram,
      rubro: cmd.rubro !== undefined ? normalizeRubro(cmd.rubro) : lead.rubro,
      baseNotes: cmd.baseNotes !== undefined ? String(cmd.baseNotes) : lead.baseNotes
    });
    ctx.needsReload = true;
    return { leadId: lead.id, updated: 1 };
  }

  if (type === 'delete_lead') {
    await deleteLead(lead.id);
    ctx.needsReload = true;
    return { leadId: lead.id, deleted: 1 };
  }

  if (type === 'set_stage') {
    await updateLeadCampaignStage(lead.id, cid, cmd.stage, {
      saleAmount: cmd.saleAmount,
      isMetaBot: cmd.isMetaBot
    });
    return { leadId: lead.id, updated: 1 };
  }

  if (type === 'enrich_lead') {
    const patch = {};
    if (cmd.rubro !== undefined) { patch.rubro = normalizeRubro(cmd.rubro); }
    if (cmd.instagram !== undefined) { patch.instagram = normalizeInstagram(cmd.instagram); }
    if (cmd.baseNotes !== undefined) { patch.baseNotes = String(cmd.baseNotes); }
    if (cmd.score !== undefined) { patch.score = normalizeScore(cmd.score); }
    if (cmd.contactMethod !== undefined) { patch.contactMethod = normalizeContactMethod(cmd.contactMethod); }
    if (Object.keys(patch).length > 0) {
      await updateLeadEnrichFields(lead.id, cid, patch);
    }
    if (cmd.suggestedMessage !== undefined) {
      await updateLeadSuggestedMessage(lead.id, cid, cmd.suggestedMessage);
    }
    return { leadId: lead.id, updated: 1 };
  }

  if (type === 'update_rubro') {
    await updateLeadRubro(lead.id, cmd.rubro);
    return { leadId: lead.id, updated: 1 };
  }

  if (type === 'add_note') {
    await addQuickNoteToLead(lead.id, cid, cmd.text || cmd.note || '');
    return { leadId: lead.id, updated: 1 };
  }

  if (type === 'remove_note') {
    if (cmd.noteId) {
      await removeQuickNoteFromLead(lead.id, cid, cmd.noteId);
    } else if (cmd.match) {
      const needle = String(cmd.match).toLowerCase();
      const cs = lead.campaignStates && lead.campaignStates[cid] ? lead.campaignStates[cid] : null;
      const notes = cs && Array.isArray(cs.quickNotes) ? cs.quickNotes : [];
      for (let i = 0; i < notes.length; i += 1) {
        if (String(notes[i].text || '').toLowerCase().includes(needle) && notes[i].id) {
          await removeQuickNoteFromLead(lead.id, cid, notes[i].id);
        }
      }
    }
    return { leadId: lead.id, updated: 1 };
  }

  if (type === 'set_reminder') {
    await updateLeadReminder(lead.id, cid, cmd.reminderAt || '', cmd.reminderReason || '');
    return { leadId: lead.id, updated: 1 };
  }

  if (type === 'add_sent_tag') {
    await addTagToLead(lead.id, cid, {
      id: cmd.tagId || cmd.id,
      label: cmd.label || cmd.tagId || 'Etiqueta',
      sentAt: cmd.sentAt
    });
    return { leadId: lead.id, updated: 1 };
  }

  if (type === 'remove_sent_tag') {
    await removeTagFromLead(lead.id, cid, cmd.tagId || cmd.id);
    return { leadId: lead.id, updated: 1 };
  }

  if (type === 'toggle_interest_tag') {
    const tagObj = resolveInterestTag(cmd.tag || cmd.label || cmd.tagId);
    if (!tagObj) { throw new Error('Etiqueta de interés inválida.'); }
    await toggleInterestTag(lead.id, cid, tagObj);
    return { leadId: lead.id, updated: 1 };
  }

  if (type === 'wa_outcome') {
    await applyLeadWhatsAppOutcome(
      lead.id, cid, cmd.outcomeAction || 'contactado',
      cmd.template || null, cmd.waLineUsed || getActiveWaLine()
    );
    return { leadId: lead.id, updated: 1 };
  }

  if (type === 'channel_touch') {
    await applyLeadChannelTouch(lead.id, cid, cmd.channel || cmd.channelKey || 'whatsapp');
    return { leadId: lead.id, updated: 1 };
  }

  if (type === 'triage_outcome') {
    await applyLeadTriageOutcome(lead.id, cid, cmd.outcomeStage || 'seguimiento', Boolean(cmd.isMetaBot));
    return { leadId: lead.id, updated: 1 };
  }

  throw new Error('Acción de lead no soportada: ' + type);
}

async function handleSystemAndCatalogAction(type, cmd, ctx) {
  if (type === 'bulk_assign_tag') {
    const cid = cmd.campaignId ? String(cmd.campaignId) : getActiveCampaignId();
    const count = await bulkAssignTagByStatuses(cid, cmd.statuses || [], {
      id: cmd.tagId || cmd.id,
      label: cmd.label || cmd.tagId || 'Etiqueta',
      sentAt: cmd.sentAt
    });
    return { updated: count };
  }

  if (type === 'create_campaign') {
    const created = createCampaign(
      cmd.name, cmd.description || '',
      Boolean(cmd.cloneTemplatesFromActive), cmd.forcedId || cmd.id || undefined
    );
    ctx.campaignChanged = true;
    return { campaignId: created.id, updated: 1 };
  }

  if (type === 'set_active_campaign') {
    const res = setActiveCampaign(String(cmd.campaignId || ''));
    if (!res) { throw new Error('Campaña no encontrada: ' + cmd.campaignId); }
    ctx.campaignChanged = true;
    return { campaignId: res.id, updated: 1 };
  }

  if (type === 'set_campaign_status') {
    const res = setCampaignStatus(String(cmd.campaignId || ''), cmd.status || 'activa');
    if (!res) { throw new Error('Campaña no encontrada: ' + cmd.campaignId); }
    ctx.campaignChanged = true;
    return { campaignId: res.id, status: res.status, updated: 1 };
  }

  if (type === 'enroll_leads') {
    const targetCid = String(cmd.campaignId || getActiveCampaignId());
    if (Array.isArray(cmd.ids) && cmd.ids.length > 0) {
      let enrolled = 0;
      for (let i = 0; i < cmd.ids.length; i += 1) {
        await updateLeadCampaignStage(String(cmd.ids[i]), targetCid, cmd.stage || 'nuevo');
        enrolled += 1;
      }
      return { enrolled, updated: enrolled };
    }
    const res = await enrollLeadsInCampaign(targetCid, cmd.mode || 'all');
    return { enrolled: res.enrolledCount, updated: res.enrolledCount };
  }

  if (type === 'add_template') {
    const tpl = addTemplate(cmd.label || '', cmd.text || '', {
      campaignId: cmd.campaignId,
      phase: cmd.phase,
      rubro: cmd.rubro
    });
    return { templateId: tpl.id, updated: 1 };
  }

  if (type === 'update_template') {
    updateTemplate(String(cmd.templateId || cmd.id || ''), cmd.label || '', cmd.text || '', {
      phase: cmd.phase,
      rubro: cmd.rubro
    });
    return { templateId: cmd.templateId || cmd.id, updated: 1 };
  }

  if (type === 'delete_template') {
    deleteTemplate(String(cmd.templateId || cmd.id || ''));
    return { templateId: cmd.templateId || cmd.id, deleted: 1 };
  }

  if (type === 'sync_tag_labels') {
    const count = await syncAllTagLabels(cmd.labelsMap || {});
    return { updated: count };
  }

  if (type === 'add_interest_tag') {
    const tag = addInterestTagDefinition(cmd.label, cmd.tone || 'hot');
    return { tagId: tag.id, updated: 1 };
  }

  if (type === 'update_interest_tag') {
    const id = String(cmd.tagId || cmd.id || '');
    updateInterestTagDefinition(id, cmd.label, cmd.tone);
    if (cmd.syncLeads !== false) {
      await renameInterestTagAcrossLeads(id, cmd.label);
    }
    return { tagId: id, updated: 1 };
  }

  if (type === 'delete_interest_tag') {
    const id = String(cmd.tagId || cmd.id || '');
    deleteInterestTagDefinition(id);
    if (cmd.removeFromLeads !== false) {
      await removeInterestTagAcrossLeads(id);
    }
    return { tagId: id, deleted: 1 };
  }

  if (type === 'set_wa_line') {
    const lineId = setActiveWaLine(cmd.lineId);
    return { lineId, updated: 1 };
  }

  if (type === 'increment_channel') {
    const ch = String(cmd.channel || 'whatsapp');
    const count = ch === 'whatsapp' ? incrementWaLineUsage(cmd.lineId) : incrementDailyChannel(ch);
    return { channel: ch, count, updated: 1 };
  }

  if (type === 'force_backup') {
    ctx.forceBackup = true;
    return { forceBackup: true };
  }

  throw new Error('Acción desconocida: ' + type);
}

const SYSTEM_ACTIONS = new Set([
  'bulk_assign_tag', 'create_campaign', 'set_active_campaign', 'set_campaign_status',
  'enroll_leads', 'add_template', 'update_template', 'delete_template', 'sync_tag_labels',
  'add_interest_tag', 'update_interest_tag', 'delete_interest_tag',
  'set_wa_line', 'increment_channel', 'force_backup'
]);

export async function executeJarvisCommandQueue(actionsList) {
  const list = Array.isArray(actionsList) ? actionsList : [];
  if (list.length === 0) {
    return { executed: 0, failed: 0, added: 0, updated: 0, deleted: 0, forceBackup: false, campaignChanged: false, logs: [] };
  }

  const ctx = {
    lookup: buildLookup(await getAllLeads()),
    needsReload: false,
    forceBackup: false,
    campaignChanged: false
  };

  let executed = 0;
  let failed = 0;
  let added = 0;
  let updated = 0;
  let deleted = 0;
  const logs = [];

  for (let i = 0; i < list.length; i += 1) {
    const cmd = list[i];
    const type = cmd && (cmd.type || cmd.action) ? String(cmd.type || cmd.action).trim() : '';
    if (!type) { continue; }
    try {
      if (ctx.needsReload) {
        ctx.lookup = buildLookup(await getAllLeads());
        ctx.needsReload = false;
      }
      const res = SYSTEM_ACTIONS.has(type)
        ? await handleSystemAndCatalogAction(type, cmd, ctx)
        : await handleLeadAction(type, cmd, ctx);
      executed += 1;
      added += res.added || 0;
      updated += res.updated || 0;
      deleted += res.deleted || 0;
      logs.push({ index: i, type, ok: true, result: res });
    } catch (err) {
      failed += 1;
      logs.push({ index: i, type, ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  return {
    executed,
    failed,
    added,
    updated,
    deleted,
    forceBackup: ctx.forceBackup,
    campaignChanged: ctx.campaignChanged,
    logs
  };
}
