//! Exhaustive unit & boundary verification for the RFC-014 Lightweight Cloud Policy Engine
//! (`crates/pika-core/src/policy.rs`).

use pika_core::policy::{
    ALL_BOT_PRESETS, ALL_CAPABILITIES, ALL_DECLARED_TOOLS, ALL_TRIGGER_KINDS,
    BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS, CONVERSATION_RUNTIME_TOOLS, LOCAL_NODE_PROPOSE_TOOLS,
    LOCAL_NODE_READ_TOOLS, PROMPT_BUDGET_RESERVE_TOKENS, SOUL_MD_MAX_BYTES, Actor, AdmissionKind,
    AgentControllerBinding,
    AgentExecFloor, BotPreset, Capability, DocumentWriteMode, ExecutionOrigin, MemoryScopeKind,
    NodeCloudControlMode, PolicyContext, PolicyDomain, PolicyEffect, PolicyError, PolicyTarget,
    PrincipalUrn, PromptBudgetOutcome, RelayRoomAction, RelaySendTarget, ReplaySafety,
    RoomMentionSender, ToolArgsHint, ToolCapability, TriggerKind, TrustClass, WaitKind,
    base_policy_effect, can_coalesce_admissions, check_prompt_budget, estimate_tokens_conservative,
    evaluate_policy, evaluate_tool_call, preset_effect, resolve_admission_trigger,
    resolve_bot_memory_visibility, resolve_bot_memory_visibility_for_context,
    resolve_concrete_node_bounds, resolve_concrete_node_bounds_after_approval,
    resolve_conversation_tool_effects, tool_to_capability, trigger_effect,
    validate_conversation_admission, validate_soul_md,
};

fn bot_ctx(
    preset: BotPreset,
    trigger_kind: TriggerKind,
    project_id: Option<&str>,
    bot_projects: &[&str],
) -> PolicyContext {
    let origin = match trigger_kind {
        TriggerKind::OwnerChat => ExecutionOrigin::CloudBot,
        TriggerKind::OwnerDocBatch => ExecutionOrigin::DocBatch,
        TriggerKind::OwnerSchedule | TriggerKind::LookAround => ExecutionOrigin::Schedule,
        TriggerKind::RoomMentionOwner | TriggerKind::RoomMentionNonOwner => {
            ExecutionOrigin::RelayRoom
        }
        TriggerKind::ExternalWebhook => ExecutionOrigin::Webhook,
    };
    PolicyContext {
        origin,
        actor: Actor::bot("bot_01JTEST"),
        preset,
        trigger_kind,
        trust_class: trigger_kind.expected_trust_class(),
        conversation_id: "conv_01JTEST".to_owned(),
        project_id: project_id.map(str::to_owned),
        bot_projects: bot_projects.iter().map(|s| (*s).to_owned()).collect(),
        target_doc_id: (trigger_kind == TriggerKind::OwnerDocBatch).then(|| "doc_target".to_owned()),
        target_room: matches!(
            trigger_kind,
            TriggerKind::RoomMentionOwner | TriggerKind::RoomMentionNonOwner
        )
        .then(|| "ops".to_owned()),
        bot_epoch: Some(1),
    }
}

// ---------------------------------------------------------------------------
// 1. Exhaustive Table 1 (PRESET_TABLE) & Table 2 (TRIGGER_TABLE) Verification
// ---------------------------------------------------------------------------

#[test]
fn preset_table_matches_rfc014_section_3_2_cell_for_cell() {
    use Capability::*;
    use PolicyEffect::{Allow, Ask, Deny};

    let expected: &[(Capability, PolicyEffect, PolicyEffect, PolicyEffect)] = &[
        (DocList, Allow, Allow, Allow),
        (DocRead, Allow, Allow, Allow),
        (DocComment, Allow, Allow, Allow),
        (DocCreate, Deny, Allow, Allow),
        (DocPropose, Deny, Allow, Allow),
        (DocUpload, Deny, Allow, Allow),
        (DocEdit, Deny, Ask, Allow),
        (DocScript, Deny, Ask, Allow),
        (DocDelete, Deny, Deny, Ask),
        (ConvRead, Allow, Allow, Allow),
        (ConvPost, Allow, Allow, Allow),
        (ConvCreate, Allow, Allow, Allow),
        (WaitManage, Allow, Allow, Allow),
        (RoomList, Allow, Allow, Allow),
        (RoomRead, Allow, Allow, Allow),
        (RoomPost, Allow, Allow, Allow),
        (ActorMessage, Allow, Allow, Allow),
        (RelayStatus, Allow, Allow, Allow),
        (MemoryBotRead, Allow, Allow, Allow),
        (MemoryBotWrite, Allow, Allow, Allow),
        (MemoryUserRead, Allow, Allow, Allow),
        (MemoryUserWrite, Deny, Ask, Allow),
        (MemoryProjectRead, Allow, Allow, Allow),
        (MemoryProjectWrite, Deny, Deny, Allow),
        (MemoryRoomRead, Allow, Allow, Allow),
        (MemoryRoomWrite, Deny, Deny, Allow),
        (MemoryForget, Deny, Deny, Ask),
        (RecallRead, Allow, Allow, Allow),
        (ToolWebSearch, Allow, Allow, Allow),
        (ToolMcpList, Deny, Allow, Allow),
        (ToolMcpCall, Deny, Ask, Allow),
        (BotReportNeed, Allow, Allow, Allow),
        (BotConfigRead, Allow, Allow, Allow),
        (NodeList, Allow, Allow, Allow),
        (NodeCapabilities, Allow, Allow, Allow),
        (WorktreeCreate, Deny, Allow, Allow),
        (WorktreeRemove, Deny, Deny, Ask),
        (AgentList, Allow, Allow, Allow),
        (AgentRead, Allow, Allow, Allow),
        (AgentSpawn, Allow, Allow, Allow),
        (AgentSend, Allow, Allow, Allow),
        (AgentStop, Allow, Allow, Allow),
        (AgentExecRead, Allow, Allow, Allow),
        (AgentExecPropose, Deny, Allow, Allow),
        (AgentExecFull, Deny, Deny, Allow),
        (ToolBrowser, Deny, Deny, Deny),
        (ToolDesktop, Deny, Deny, Deny),
    ];

    assert_eq!(expected.len(), Capability::COUNT);
    for &(cap, r, p, o) in expected {
        assert_eq!(
            preset_effect(BotPreset::Reader, cap),
            r,
            "PRESET_TABLE[Reader][{cap}]"
        );
        assert_eq!(
            preset_effect(BotPreset::Proposer, cap),
            p,
            "PRESET_TABLE[Proposer][{cap}]"
        );
        assert_eq!(
            preset_effect(BotPreset::Operator, cap),
            o,
            "PRESET_TABLE[Operator][{cap}]"
        );
        assert!(
            r <= p && p <= o,
            "preset monotonicity violated for {cap}: Reader={r:?}, Proposer={p:?}, Operator={o:?}"
        );
    }
}

#[test]
fn trigger_table_matches_rfc014_section_3_3_cell_for_cell() {
    use Capability::*;
    use PolicyEffect::{Allow, Ask, Deny};

    // Columns: [OwnerChat, OwnerDocBatch, OwnerSchedule, LookAround, RoomMentionOwner, RoomMentionNonOwner, ExternalWebhook]
    let expected: &[(Capability, [PolicyEffect; 7])] = &[
        (DocList, [Allow, Allow, Allow, Allow, Allow, Allow, Allow]),
        (DocRead, [Allow, Allow, Allow, Allow, Allow, Allow, Allow]),
        (DocComment, [Allow, Allow, Allow, Deny, Allow, Allow, Allow]),
        (DocCreate, [Allow, Allow, Allow, Deny, Allow, Deny, Deny]),
        (DocPropose, [Allow, Allow, Allow, Deny, Allow, Allow, Allow]),
        (DocUpload, [Allow, Allow, Allow, Deny, Allow, Deny, Deny]),
        (DocEdit, [Allow, Allow, Allow, Deny, Allow, Ask, Ask]),
        (DocScript, [Allow, Allow, Allow, Deny, Allow, Ask, Ask]),
        (DocDelete, [Allow, Ask, Ask, Deny, Ask, Deny, Deny]),
        (ConvRead, [Allow, Allow, Allow, Allow, Allow, Allow, Allow]),
        (ConvPost, [Allow, Allow, Allow, Deny, Allow, Allow, Allow]),
        (ConvCreate, [Allow, Allow, Allow, Deny, Allow, Deny, Deny]),
        (WaitManage, [Allow, Allow, Allow, Allow, Allow, Allow, Allow]),
        (RoomList, [Allow, Deny, Allow, Allow, Allow, Allow, Deny]),
        (RoomRead, [Allow, Deny, Allow, Allow, Allow, Allow, Deny]),
        (RoomPost, [Allow, Deny, Allow, Deny, Allow, Allow, Ask]),
        (ActorMessage, [Allow, Deny, Allow, Deny, Allow, Deny, Deny]),
        (RelayStatus, [Allow, Deny, Allow, Deny, Allow, Deny, Deny]),
        (MemoryBotRead, [Allow, Allow, Allow, Allow, Allow, Allow, Allow]),
        (MemoryBotWrite, [Allow, Allow, Allow, Deny, Allow, Deny, Deny]),
        (MemoryUserRead, [Allow, Allow, Allow, Deny, Deny, Deny, Deny]),
        (MemoryUserWrite, [Allow, Allow, Allow, Deny, Deny, Deny, Deny]),
        (MemoryProjectRead, [Allow, Allow, Allow, Allow, Allow, Deny, Deny]),
        (MemoryProjectWrite, [Allow, Allow, Allow, Deny, Allow, Deny, Deny]),
        (MemoryRoomRead, [Allow, Deny, Allow, Deny, Allow, Deny, Deny]),
        (MemoryRoomWrite, [Allow, Deny, Allow, Deny, Deny, Deny, Deny]),
        (MemoryForget, [Allow, Deny, Ask, Deny, Ask, Deny, Deny]),
        (RecallRead, [Allow, Allow, Allow, Allow, Allow, Deny, Deny]),
        (ToolWebSearch, [Allow, Allow, Allow, Deny, Allow, Ask, Ask]),
        (ToolMcpList, [Allow, Allow, Allow, Deny, Allow, Deny, Deny]),
        (ToolMcpCall, [Allow, Ask, Allow, Deny, Allow, Ask, Ask]),
        (BotReportNeed, [Allow, Allow, Allow, Allow, Allow, Allow, Allow]),
        (BotConfigRead, [Allow, Allow, Allow, Allow, Allow, Allow, Allow]),
        (NodeList, [Allow, Allow, Allow, Allow, Allow, Allow, Allow]),
        (NodeCapabilities, [Allow, Allow, Allow, Allow, Allow, Allow, Allow]),
        (WorktreeCreate, [Allow, Allow, Allow, Deny, Allow, Ask, Ask]),
        (WorktreeRemove, [Allow, Ask, Ask, Deny, Ask, Deny, Deny]),
        (AgentList, [Allow, Allow, Allow, Allow, Allow, Allow, Allow]),
        (AgentRead, [Allow, Allow, Allow, Allow, Allow, Allow, Allow]),
        (AgentSpawn, [Allow, Allow, Allow, Deny, Allow, Ask, Ask]),
        (AgentSend, [Allow, Allow, Allow, Deny, Allow, Ask, Ask]),
        (AgentStop, [Allow, Allow, Allow, Allow, Allow, Allow, Allow]),
        (AgentExecRead, [Allow, Allow, Allow, Allow, Allow, Ask, Ask]),
        (AgentExecPropose, [Allow, Allow, Allow, Deny, Allow, Ask, Ask]),
        (AgentExecFull, [Allow, Ask, Allow, Deny, Allow, Deny, Deny]),
        (ToolBrowser, [Allow, Deny, Deny, Deny, Deny, Deny, Deny]),
        (ToolDesktop, [Allow, Deny, Deny, Deny, Deny, Deny, Deny]),
    ];

    assert_eq!(expected.len(), Capability::COUNT);
    for &(cap, row) in expected {
        for (idx, &trigger) in ALL_TRIGGER_KINDS.iter().enumerate() {
            assert_eq!(
                trigger_effect(trigger, cap),
                row[idx],
                "TRIGGER_TABLE[{}][{cap}]",
                trigger.as_str()
            );
        }
    }
}

#[test]
fn exhaustive_3x7xn_matrix_meet_monotonicity_and_in_scope_parity() {
    let mut cell_count = 0usize;

    for &trigger in &ALL_TRIGGER_KINDS {
        for &cap in ALL_CAPABILITIES {
            let r = base_policy_effect(BotPreset::Reader, trigger, cap);
            let p = base_policy_effect(BotPreset::Proposer, trigger, cap);
            let o = base_policy_effect(BotPreset::Operator, trigger, cap);
            assert!(
                r <= p && p <= o,
                "meet monotonicity violated for trigger={} cap={cap}: R={r:?} P={p:?} O={o:?}",
                trigger.as_str()
            );

            for &preset in &ALL_BOT_PRESETS {
                cell_count += 1;
                let expected_base = preset_effect(preset, cap).stricter(trigger_effect(trigger, cap));
                assert_eq!(base_policy_effect(preset, trigger, cap), expected_base);

                // In-scope `evaluate_policy` with no node ceiling matches `base_policy_effect`.
                let ctx = bot_ctx(preset, trigger, Some("proj_A"), &["proj_A"]);
                let target = PolicyTarget::for_context(cap, &ctx);
                let decision = evaluate_policy(&ctx, &target, None);
                assert_eq!(
                    decision.effect, expected_base,
                    "in-scope mismatch for preset={} trigger={} cap={cap} reason={}",
                    preset.as_str(),
                    trigger.as_str(),
                    decision.reason
                );
            }
        }

        // Execution floor monotonicity holds across every (preset, trigger) cell:
        // AgentExecFull <= AgentExecPropose <= AgentExecRead.
        for &preset in &ALL_BOT_PRESETS {
            let read_eff = base_policy_effect(preset, trigger, Capability::AgentExecRead);
            let prop_eff = base_policy_effect(preset, trigger, Capability::AgentExecPropose);
            let full_eff = base_policy_effect(preset, trigger, Capability::AgentExecFull);
            assert!(
                full_eff <= prop_eff && prop_eff <= read_eff,
                "exec floor ordering violated for preset={} trigger={}",
                preset.as_str(),
                trigger.as_str()
            );
        }
    }

    assert_eq!(cell_count, 3 * 7 * Capability::COUNT);
}

// ---------------------------------------------------------------------------
// 2. Closed AdmissionKind <-> TriggerKind & Room Trust Inheritance
// ---------------------------------------------------------------------------

#[test]
fn admission_trigger_mapping_and_room_bot_to_bot_trust_inheritance() {
    assert_eq!(
        resolve_admission_trigger(AdmissionKind::UserChat, None, false, None).unwrap(),
        (TriggerKind::OwnerChat, TrustClass::OwnerTrusted)
    );
    assert_eq!(
        resolve_admission_trigger(AdmissionKind::DocBatch, None, false, None).unwrap(),
        (TriggerKind::OwnerDocBatch, TrustClass::OwnerTrusted)
    );
    assert_eq!(
        resolve_admission_trigger(AdmissionKind::Schedule, None, false, None).unwrap(),
        (TriggerKind::OwnerSchedule, TrustClass::OwnerTrusted)
    );
    assert_eq!(
        resolve_admission_trigger(AdmissionKind::Schedule, None, true, None).unwrap(),
        (TriggerKind::LookAround, TrustClass::OwnerTrusted)
    );
    assert_eq!(
        resolve_admission_trigger(AdmissionKind::Webhook, None, false, None).unwrap(),
        (TriggerKind::ExternalWebhook, TrustClass::UntrustedExternal)
    );

    // Single-owner #room Bot-to-Bot trust inheritance:
    // Human -> RoomMentionOwner (OwnerTrusted)
    assert_eq!(
        resolve_admission_trigger(
            AdmissionKind::RoomMention,
            Some(&RoomMentionSender::HumanOwner),
            false,
            None,
        )
        .unwrap(),
        (TriggerKind::RoomMentionOwner, TrustClass::OwnerTrusted)
    );
    // Own owner_trusted Bot/Agent -> RoomMentionOwner (OwnerTrusted)
    assert_eq!(
        resolve_admission_trigger(
            AdmissionKind::RoomMention,
            Some(&RoomMentionSender::OwnBotOrAgent {
                trust_class: TrustClass::OwnerTrusted,
            }),
            false,
            None,
        )
        .unwrap(),
        (TriggerKind::RoomMentionOwner, TrustClass::OwnerTrusted)
    );
    // Own untrusted_external Bot/Agent (e.g. webhook cascade) -> RoomMentionNonOwner (never escalates!)
    assert_eq!(
        resolve_admission_trigger(
            AdmissionKind::RoomMention,
            Some(&RoomMentionSender::OwnBotOrAgent {
                trust_class: TrustClass::UntrustedExternal,
            }),
            false,
            None,
        )
        .unwrap(),
        (TriggerKind::RoomMentionNonOwner, TrustClass::UntrustedExternal)
    );
    // External peer -> RoomMentionNonOwner (UntrustedExternal)
    assert_eq!(
        resolve_admission_trigger(
            AdmissionKind::RoomMention,
            Some(&RoomMentionSender::ExternalPeer),
            false,
            None,
        )
        .unwrap(),
        (TriggerKind::RoomMentionNonOwner, TrustClass::UntrustedExternal)
    );
    // Missing room sender fails closed.
    assert!(resolve_admission_trigger(AdmissionKind::RoomMention, None, false, None).is_err());

    // Continuation admissions inherit originating (TriggerKind, TrustClass) without escalating.
    for kind in [
        AdmissionKind::AgentEvent,
        AdmissionKind::ApprovalResult,
        AdmissionKind::WaitFired,
    ] {
        assert!(kind.is_continuation());
        assert!(!kind.bumps_user_takeover_epoch());
        for &trigger in &ALL_TRIGGER_KINDS {
            let trust = trigger.expected_trust_class();
            assert_eq!(
                resolve_admission_trigger(kind, None, false, Some((trigger, trust))).unwrap(),
                (trigger, trust)
            );
        }
        // Forged mismatch between trigger & trust rejected!
        assert!(matches!(
            resolve_admission_trigger(
                kind,
                None,
                false,
                Some((TriggerKind::ExternalWebhook, TrustClass::OwnerTrusted))
            ),
            Err(PolicyError::TriggerTrustMismatch { .. })
        ));
        // Missing originating context rejected!
        assert!(resolve_admission_trigger(kind, None, false, None).is_err());
    }

    assert!(AdmissionKind::UserChat.bumps_user_takeover_epoch());
    assert!(!AdmissionKind::RoomMention.bumps_user_takeover_epoch());
    assert!(!AdmissionKind::Schedule.bumps_user_takeover_epoch());
    assert!(!AdmissionKind::Webhook.bumps_user_takeover_epoch());
    assert!(!AdmissionKind::DocBatch.bumps_user_takeover_epoch());

    // Immutable Conversation validation & coalescing rules.
    assert!(
        validate_conversation_admission(
            TrustClass::OwnerTrusted,
            Some("proj_A"),
            TrustClass::OwnerTrusted,
            Some("proj_A"),
            TriggerKind::OwnerChat,
        )
        .is_ok()
    );
    assert!(matches!(
        validate_conversation_admission(
            TrustClass::OwnerTrusted,
            Some("proj_A"),
            TrustClass::UntrustedExternal,
            Some("proj_A"),
            TriggerKind::ExternalWebhook,
        ),
        Err(PolicyError::TrustClassMismatch { .. })
    ));
    assert!(matches!(
        validate_conversation_admission(
            TrustClass::OwnerTrusted,
            Some("proj_A"),
            TrustClass::OwnerTrusted,
            Some("proj_B"),
            TriggerKind::OwnerChat,
        ),
        Err(PolicyError::ProjectMismatch { .. })
    ));
    assert!(matches!(
        validate_conversation_admission(
            TrustClass::OwnerTrusted,
            None,
            TrustClass::OwnerTrusted,
            None,
            TriggerKind::RoomMentionNonOwner,
        ),
        Err(PolicyError::TriggerTrustMismatch { .. })
    ));

    assert!(can_coalesce_admissions(
        TrustClass::OwnerTrusted,
        TriggerKind::OwnerChat,
        TrustClass::OwnerTrusted,
        TriggerKind::OwnerChat,
    ));
    // Same trust class but different trigger ceilings NEVER coalesce!
    assert!(!can_coalesce_admissions(
        TrustClass::OwnerTrusted,
        TriggerKind::OwnerChat,
        TrustClass::OwnerTrusted,
        TriggerKind::LookAround,
    ));
    assert!(!can_coalesce_admissions(
        TrustClass::OwnerTrusted,
        TriggerKind::OwnerSchedule,
        TrustClass::OwnerTrusted,
        TriggerKind::RoomMentionOwner,
    ));
}

// ---------------------------------------------------------------------------
// 3. Explicit Scope Checks (`this doc`, `this room`, `own conv`, `this project`,
//    No Bot DM, Agent ownership/trust isolation, Attribution vs Authority)
// ---------------------------------------------------------------------------

#[test]
fn scope_this_doc_attenuation_on_owner_doc_batch() {
    use Capability::*;
    use PolicyEffect::{Allow, Ask, Deny};

    let op_ctx = bot_ctx(
        BotPreset::Operator,
        TriggerKind::OwnerDocBatch,
        Some("proj_A"),
        &["proj_A"],
    );

    // Same doc (`doc_target`): keeps base effects.
    for cap in [DocList, DocRead, DocComment, DocPropose, DocCreate, DocUpload, DocEdit, DocScript] {
        let target = PolicyTarget::for_context(cap, &op_ctx).with_doc_id("doc_target");
        assert_eq!(evaluate_policy(&op_ctx, &target, None).effect, Allow, "{cap} on this doc");
    }
    let del_same = PolicyTarget::for_context(DocDelete, &op_ctx).with_doc_id("doc_target");
    assert_eq!(evaluate_policy(&op_ctx, &del_same, None).effect, Ask);

    // Other doc (`doc_other`): read/list remain Allow; mutations attenuate to Ask; delete becomes Deny!
    for cap in [DocList, DocRead] {
        let target = PolicyTarget::for_context(cap, &op_ctx).with_doc_id("doc_other");
        assert_eq!(evaluate_policy(&op_ctx, &target, None).effect, Allow, "{cap} on other doc");
    }
    for cap in [DocComment, DocPropose, DocCreate, DocUpload, DocEdit, DocScript] {
        let target = PolicyTarget::for_context(cap, &op_ctx).with_doc_id("doc_other");
        let decision = evaluate_policy(&op_ctx, &target, None);
        assert_eq!(decision.effect, Ask, "{cap} on other doc must attenuate to Ask");
        assert_eq!(decision.reason, "other_doc_requires_approval");
    }
    let del_other = PolicyTarget::for_context(DocDelete, &op_ctx).with_doc_id("doc_other");
    let del_decision = evaluate_policy(&op_ctx, &del_other, None);
    assert_eq!(del_decision.effect, Deny);
    assert_eq!(del_decision.reason, "other_doc_delete_denied");

    // Reader preset on other doc: Deny stays Deny (NEVER escalates to Ask!), Comment attenuates Allow -> Ask.
    let reader_ctx = bot_ctx(
        BotPreset::Reader,
        TriggerKind::OwnerDocBatch,
        Some("proj_A"),
        &["proj_A"],
    );
    assert_eq!(
        evaluate_policy(
            &reader_ctx,
            &PolicyTarget::for_context(DocComment, &reader_ctx).with_doc_id("doc_other"),
            None
        )
        .effect,
        Ask
    );
    assert_eq!(
        evaluate_policy(
            &reader_ctx,
            &PolicyTarget::for_context(DocEdit, &reader_ctx).with_doc_id("doc_other"),
            None
        )
        .effect,
        Deny
    );
    assert_eq!(
        evaluate_policy(
            &reader_ctx,
            &PolicyTarget::for_context(DocDelete, &reader_ctx).with_doc_id("doc_other"),
            None
        )
        .effect,
        Deny
    );

    // Missing doc_id on OwnerDocBatch is treated as NOT `this doc` (fail-closed attenuation).
    let mut missing_doc = PolicyTarget::for_context(DocEdit, &op_ctx);
    missing_doc.doc_id = None;
    assert_eq!(evaluate_policy(&op_ctx, &missing_doc, None).effect, Ask);
}

#[test]
fn scope_this_room_on_room_mentions() {
    use Capability::*;
    use PolicyEffect::{Allow, Deny};

    let owner_room_ctx = bot_ctx(
        BotPreset::Operator,
        TriggerKind::RoomMentionOwner,
        Some("proj_A"),
        &["proj_A"],
    );

    // In-scope room `"ops"`
    for cap in [RoomRead, RoomPost, MemoryRoomRead] {
        let target = PolicyTarget::for_context(cap, &owner_room_ctx).with_room("ops");
        assert_eq!(evaluate_policy(&owner_room_ctx, &target, None).effect, Allow);
    }
    // `MemoryRoomWrite` is denied by Table 2 even in `this room`.
    assert_eq!(
        evaluate_policy(
            &owner_room_ctx,
            &PolicyTarget::for_context(MemoryRoomWrite, &owner_room_ctx).with_room("ops"),
            None,
        )
        .effect,
        Deny
    );

    // Out-of-scope room `"general"` or missing room -> Deny("out_of_room_scope").
    for cap in [RoomRead, RoomPost, MemoryRoomRead] {
        let other = PolicyTarget::for_context(cap, &owner_room_ctx).with_room("general");
        let decision = evaluate_policy(&owner_room_ctx, &other, None);
        assert_eq!(decision.effect, Deny);
        assert_eq!(decision.reason, "out_of_room_scope");

        let mut missing = PolicyTarget::for_context(cap, &owner_room_ctx);
        missing.room_name = None;
        let decision = evaluate_policy(&owner_room_ctx, &missing, None);
        assert_eq!(decision.effect, Deny);
        assert_eq!(decision.reason, "out_of_room_scope");
    }

    // Untrusted `RoomMentionNonOwner`: `RoomRead`/`RoomPost` only in `"ops"`; `MemoryRoomRead` denied even in `"ops"`.
    let non_owner_ctx = bot_ctx(
        BotPreset::Operator,
        TriggerKind::RoomMentionNonOwner,
        Some("proj_A"),
        &["proj_A"],
    );
    assert_eq!(
        evaluate_policy(
            &non_owner_ctx,
            &PolicyTarget::for_context(RoomRead, &non_owner_ctx).with_room("ops"),
            None
        )
        .effect,
        Allow
    );
    assert_eq!(
        evaluate_policy(
            &non_owner_ctx,
            &PolicyTarget::for_context(RoomPost, &non_owner_ctx).with_room("ops"),
            None
        )
        .effect,
        Allow
    );
    let other_room = evaluate_policy(
        &non_owner_ctx,
        &PolicyTarget::for_context(RoomPost, &non_owner_ctx).with_room("secret"),
        None,
    );
    assert_eq!(other_room.effect, Deny);
    assert_eq!(other_room.reason, "out_of_room_scope");

    assert_eq!(
        evaluate_policy(
            &non_owner_ctx,
            &PolicyTarget::for_context(MemoryRoomRead, &non_owner_ctx).with_room("ops"),
            None
        )
        .effect,
        Deny
    );
}

#[test]
fn scope_own_conversation_enforced_strictly() {
    use Capability::*;
    use PolicyEffect::{Allow, Deny};

    let ctx = bot_ctx(
        BotPreset::Operator,
        TriggerKind::OwnerChat,
        Some("proj_A"),
        &["proj_A"],
    );

    for cap in [ConvRead, ConvPost, ConvCreate, WaitManage] {
        // Own conversation + own actor -> Allow
        let own = PolicyTarget::for_context(cap, &ctx);
        assert_eq!(evaluate_policy(&ctx, &own, None).effect, Allow);

        // Foreign conversation ID -> Deny("out_of_conversation_scope")
        let foreign_id =
            PolicyTarget::new(cap).with_conversation("conv_OTHER", ctx.actor.clone());
        let d1 = evaluate_policy(&ctx, &foreign_id, None);
        assert_eq!(d1.effect, Deny);
        assert_eq!(d1.reason, "out_of_conversation_scope");

        // Same conversation ID, wrong owner -> Deny("out_of_conversation_scope")
        let foreign_owner =
            PolicyTarget::new(cap).with_conversation("conv_01JTEST", Actor::bot("bot_OTHER"));
        let d2 = evaluate_policy(&ctx, &foreign_owner, None);
        assert_eq!(d2.effect, Deny);
        assert_eq!(d2.reason, "out_of_conversation_scope");

        // Missing conversation ID -> Deny("out_of_conversation_scope")
        let missing = PolicyTarget::new(cap);
        let d3 = evaluate_policy(&ctx, &missing, None);
        assert_eq!(d3.effect, Deny);
        assert_eq!(d3.reason, "out_of_conversation_scope");
    }
}

#[test]
fn scope_this_project_intersection_and_untrusted_memory_denial() {
    use Capability::*;
    use PolicyEffect::{Allow, Deny};

    // Trusted scoped Conversation (`proj_A`) on multi-project Bot (`[proj_A, proj_B]`).
    let scoped = bot_ctx(
        BotPreset::Operator,
        TriggerKind::OwnerChat,
        Some("proj_A"),
        &["proj_A", "proj_B"],
    );
    for cap in [MemoryProjectRead, MemoryProjectWrite, RecallRead, DocRead, DocEdit] {
        assert_eq!(
            evaluate_policy(&scoped, &PolicyTarget::for_context(cap, &scoped).with_project("proj_A"), None).effect,
            Allow,
            "{cap} on proj_A"
        );
        let d_b = evaluate_policy(
            &scoped,
            &PolicyTarget::for_context(cap, &scoped).with_project("proj_B"),
            None,
        );
        assert_eq!(d_b.effect, Deny, "{cap} on proj_B must be denied when conv is scoped to proj_A");
        assert_eq!(d_b.reason, "out_of_project_scope");

        let d_c = evaluate_policy(
            &scoped,
            &PolicyTarget::for_context(cap, &scoped).with_project("proj_C"),
            None,
        );
        assert_eq!(d_c.effect, Deny);
        assert_eq!(d_c.reason, "out_of_project_scope");
    }

    // Revoked project membership (`conv.project_id = proj_X`, `bot_projects = [proj_A]`): empty intersection!
    let revoked = bot_ctx(
        BotPreset::Operator,
        TriggerKind::OwnerChat,
        Some("proj_X"),
        &["proj_A"],
    );
    for cap in [MemoryProjectRead, MemoryProjectWrite, RecallRead, DocRead] {
        let d = evaluate_policy(
            &revoked,
            &PolicyTarget::for_context(cap, &revoked).with_project("proj_X"),
            None,
        );
        assert_eq!(d.effect, Deny);
        assert_eq!(d.reason, "out_of_project_scope");
    }

    // Trusted unscoped Conversation (`None`) on multi-project Bot (`[proj_A, proj_B]`): both A and B permitted, C denied.
    let unscoped = bot_ctx(
        BotPreset::Operator,
        TriggerKind::OwnerChat,
        None,
        &["proj_A", "proj_B"],
    );
    for cap in [MemoryProjectRead, MemoryProjectWrite, RecallRead, DocRead] {
        assert_eq!(
            evaluate_policy(&unscoped, &PolicyTarget::for_context(cap, &unscoped).with_project("proj_A"), None).effect,
            Allow
        );
        assert_eq!(
            evaluate_policy(&unscoped, &PolicyTarget::for_context(cap, &unscoped).with_project("proj_B"), None).effect,
            Allow
        );
        let d_c = evaluate_policy(
            &unscoped,
            &PolicyTarget::for_context(cap, &unscoped).with_project("proj_C"),
            None,
        );
        assert_eq!(d_c.effect, Deny);
        assert_eq!(d_c.reason, "out_of_project_scope");
    }

    // UntrustedExternal: MemoryUser*, MemoryProject*, MemoryRoom*, RecallRead ALWAYS denied even on matching project!
    let untrusted = bot_ctx(
        BotPreset::Operator,
        TriggerKind::ExternalWebhook,
        Some("proj_A"),
        &["proj_A"],
    );
    for cap in [
        MemoryUserRead,
        MemoryUserWrite,
        MemoryProjectRead,
        MemoryProjectWrite,
        MemoryRoomRead,
        MemoryRoomWrite,
        RecallRead,
    ] {
        let d = evaluate_policy(
            &untrusted,
            &PolicyTarget::for_context(cap, &untrusted).with_project("proj_A"),
            None,
        );
        assert_eq!(d.effect, Deny);
        assert_eq!(d.reason, "untrusted_memory_scope_denied");
    }
    // UntrustedExternal still allows in-project DocRead / DocComment / DocPropose while blocking out-of-project!
    assert_eq!(
        evaluate_policy(
            &untrusted,
            &PolicyTarget::for_context(DocPropose, &untrusted).with_project("proj_A"),
            None,
        )
        .effect,
        Allow
    );
    assert_eq!(
        evaluate_policy(
            &untrusted,
            &PolicyTarget::for_context(DocPropose, &untrusted).with_project("proj_B"),
            None,
        )
        .effect,
        Deny
    );
}

#[test]
fn no_bot_dm_refused_unconditionally_opus_m7() {
    use PolicyEffect::{Allow, Deny};

    let op_chat = bot_ctx(
        BotPreset::Operator,
        TriggerKind::OwnerChat,
        Some("proj_A"),
        &["proj_A"],
    );

    // Bot DM to another Bot -> unconditionally Deny("bot_dm_refused_use_room")
    let dm_other = PolicyTarget::new(Capability::ActorMessage).with_target_actor(Actor::bot("bot_peer"));
    let d1 = evaluate_policy(&op_chat, &dm_other, None);
    assert_eq!(d1.effect, Deny);
    assert_eq!(d1.reason, "bot_dm_refused_use_room");

    // Bot DM to self -> unconditionally Deny("bot_dm_refused_use_room")
    let dm_self = PolicyTarget::new(Capability::ActorMessage).with_target_actor(op_chat.actor.clone());
    let d2 = evaluate_policy(&op_chat, &dm_self, None);
    assert_eq!(d2.effect, Deny);
    assert_eq!(d2.reason, "bot_dm_refused_use_room");

    // Message to Human owner -> Allow
    let to_human = PolicyTarget::new(Capability::ActorMessage).with_target_actor(Actor::Human);
    assert_eq!(evaluate_policy(&op_chat, &to_human, None).effect, Allow);

    // Message to own-controlled Agent matching (actor, trust_class, project_id) -> Allow
    let to_own_agent = PolicyTarget::new(Capability::ActorMessage)
        .with_target_agent(op_chat.self_agent_binding());
    assert_eq!(evaluate_policy(&op_chat, &to_own_agent, None).effect, Allow);

    // Message to Agent controlled by different Bot -> Deny
    let foreign_agent = AgentControllerBinding {
        actor: Actor::bot("bot_OTHER"),
        conversation_id: "conv_01JTEST".to_owned(),
        trust_class: TrustClass::OwnerTrusted,
        project_id: Some("proj_A".to_owned()),
    };
    let to_foreign_agent =
        PolicyTarget::new(Capability::ActorMessage).with_target_agent(foreign_agent);
    assert_eq!(evaluate_policy(&op_chat, &to_foreign_agent, None).effect, Deny);

    // Missing target -> fail closed
    assert_eq!(
        evaluate_policy(&op_chat, &PolicyTarget::new(Capability::ActorMessage), None).effect,
        Deny
    );

    // Cloud Human also refused Bot DM!
    let cloud_human = PolicyContext {
        origin: ExecutionOrigin::CloudConvDo,
        actor: Actor::Human,
        preset: BotPreset::Operator,
        trigger_kind: TriggerKind::OwnerChat,
        trust_class: TrustClass::OwnerTrusted,
        conversation_id: "conv_human".to_owned(),
        project_id: None,
        bot_projects: vec![],
        target_doc_id: None,
        target_room: None,
        bot_epoch: None,
    };
    let human_dm_bot = evaluate_policy(&cloud_human, &dm_other, None);
    assert_eq!(human_dm_bot.effect, Deny);
    assert_eq!(human_dm_bot.reason, "bot_dm_refused_use_room");
}

#[test]
fn agent_ownership_and_untrusted_cross_conversation_isolation() {
    use Capability::{AgentRead, AgentSend, AgentStop};
    use PolicyEffect::{Allow, Ask, Deny};

    // Trusted Bot A (proj_A, conv_1):
    let trusted = bot_ctx(
        BotPreset::Operator,
        TriggerKind::OwnerChat,
        Some("proj_A"),
        &["proj_A"],
    );
    let own_same_conv = trusted.self_agent_binding();
    let own_other_conv = AgentControllerBinding {
        conversation_id: "conv_OTHER".to_owned(),
        ..own_same_conv.clone()
    };
    let other_actor = AgentControllerBinding {
        actor: Actor::bot("bot_B"),
        ..own_same_conv.clone()
    };
    let other_trust = AgentControllerBinding {
        trust_class: TrustClass::UntrustedExternal,
        ..own_same_conv.clone()
    };
    let other_project = AgentControllerBinding {
        project_id: Some("proj_B".to_owned()),
        ..own_same_conv.clone()
    };

    for cap in [AgentRead, AgentSend, AgentStop] {
        assert_eq!(
            evaluate_policy(&trusted, &PolicyTarget::new(cap).with_target_agent(own_same_conv.clone()), None).effect,
            Allow
        );
        assert_eq!(
            evaluate_policy(&trusted, &PolicyTarget::new(cap).with_target_agent(own_other_conv.clone()), None).effect,
            Allow
        );
        assert_eq!(
            evaluate_policy(&trusted, &PolicyTarget::new(cap).with_target_agent(other_actor.clone()), None).reason,
            "agent_controller_actor_mismatch"
        );
        assert_eq!(
            evaluate_policy(&trusted, &PolicyTarget::new(cap).with_target_agent(other_trust.clone()), None).reason,
            "agent_controller_trust_mismatch"
        );
        assert_eq!(
            evaluate_policy(&trusted, &PolicyTarget::new(cap).with_target_agent(other_project.clone()), None).reason,
            "agent_controller_project_mismatch"
        );
        assert_eq!(
            evaluate_policy(&trusted, &PolicyTarget::new(cap), None).reason,
            "missing_agent_controller_binding"
        );
    }

    // UntrustedExternal Bot A (proj_A, conv_01JTEST): may inspect/control ONLY agents spawned by
    // its OWN conversation_id!
    let untrusted = bot_ctx(
        BotPreset::Operator,
        TriggerKind::ExternalWebhook,
        Some("proj_A"),
        &["proj_A"],
    );
    let untrusted_same_conv = untrusted.self_agent_binding();
    let untrusted_other_conv = AgentControllerBinding {
        conversation_id: "conv_OTHER_WEBHOOK".to_owned(),
        ..untrusted_same_conv.clone()
    };

    assert_eq!(
        evaluate_policy(&untrusted, &PolicyTarget::new(AgentRead).with_target_agent(untrusted_same_conv.clone()), None).effect,
        Allow
    );
    assert_eq!(
        evaluate_policy(&untrusted, &PolicyTarget::new(AgentStop).with_target_agent(untrusted_same_conv.clone()), None).effect,
        Allow
    );
    assert_eq!(
        evaluate_policy(&untrusted, &PolicyTarget::new(AgentSend).with_target_agent(untrusted_same_conv), None).effect,
        Ask
    );

    for cap in [AgentRead, AgentSend, AgentStop] {
        let d = evaluate_policy(
            &untrusted,
            &PolicyTarget::new(cap).with_target_agent(untrusted_other_conv.clone()),
            None,
        );
        assert_eq!(d.effect, Deny);
        assert_eq!(d.reason, "untrusted_agent_cross_conversation_denied");

        // Untrusted cannot inspect an owner_trusted Agent!
        let d_trusted = evaluate_policy(
            &untrusted,
            &PolicyTarget::new(cap).with_target_agent(own_same_conv.clone()),
            None,
        );
        assert_eq!(d_trusted.effect, Deny);
        assert_eq!(d_trusted.reason, "agent_controller_trust_mismatch");
    }
}

#[test]
fn attribution_never_confers_e2e_authority_and_bot_cannot_forge_e2e_or_trust() {
    use PolicyEffect::{Allow, Deny};

    // Human + E2eClient bypasses Node Local Ceiling.
    let e2e_human = PolicyContext {
        origin: ExecutionOrigin::E2eClient,
        actor: Actor::Human,
        preset: BotPreset::Reader,
        trigger_kind: TriggerKind::OwnerChat,
        trust_class: TrustClass::OwnerTrusted,
        conversation_id: "conv_e2e".to_owned(),
        project_id: None,
        bot_projects: vec![],
        target_doc_id: None,
        target_room: None,
        bot_epoch: None,
    };
    assert_eq!(
        evaluate_policy(
            &e2e_human,
            &PolicyTarget::new(Capability::AgentExecFull),
            Some(NodeCloudControlMode::Off),
        )
        .effect,
        Allow
    );

    // Human + CloudConvDo IS still bounded by NodeCloudControlMode!
    let cloud_human = PolicyContext {
        origin: ExecutionOrigin::CloudConvDo,
        ..e2e_human.clone()
    };
    let off = evaluate_policy(
        &cloud_human,
        &PolicyTarget::new(Capability::AgentExecFull),
        Some(NodeCloudControlMode::Off),
    );
    assert_eq!(off.effect, Deny);
    assert_eq!(off.reason, "node_cloud_control_off");

    let prop = evaluate_policy(
        &cloud_human,
        &PolicyTarget::new(Capability::AgentExecFull),
        Some(NodeCloudControlMode::ProposeOnly),
    );
    assert_eq!(prop.effect, Deny);
    assert_eq!(prop.reason, "node_cloud_control_propose_only");

    assert_eq!(
        evaluate_policy(
            &cloud_human,
            &PolicyTarget::new(Capability::AgentExecPropose),
            Some(NodeCloudControlMode::ProposeOnly),
        )
        .effect,
        Allow
    );
    // CloudDomain unaffected for Cloud Human even when node ceiling is Off!
    assert_eq!(
        evaluate_policy(
            &cloud_human,
            &PolicyTarget::new(Capability::DocEdit),
            Some(NodeCloudControlMode::Off),
        )
        .effect,
        Allow
    );

    // Bot claiming E2eClient origin fails closed!
    let mut bad_origin = bot_ctx(BotPreset::Operator, TriggerKind::OwnerChat, None, &[]);
    bad_origin.origin = ExecutionOrigin::E2eClient;
    let d_origin = evaluate_policy(
        &bad_origin,
        &PolicyTarget::for_context(Capability::DocRead, &bad_origin),
        None,
    );
    assert_eq!(d_origin.effect, Deny);
    assert_eq!(d_origin.reason, "bot_cannot_use_e2e_origin");

    // Bot with mismatched (ExternalWebhook, OwnerTrusted) fails closed!
    let mut forged_trust = bot_ctx(BotPreset::Operator, TriggerKind::ExternalWebhook, None, &[]);
    forged_trust.trust_class = TrustClass::OwnerTrusted;
    let d_trust = evaluate_policy(
        &forged_trust,
        &PolicyTarget::for_context(Capability::DocRead, &forged_trust),
        None,
    );
    assert_eq!(d_trust.effect, Deny);
    assert_eq!(d_trust.reason, "trigger_trust_mismatch");
}

// ---------------------------------------------------------------------------
// 4. NodeCloudControlMode Ceiling & Strict CloudDomain Non-Leakage
// ---------------------------------------------------------------------------

#[test]
fn node_cloud_control_mode_bounds_node_domain_and_never_leaks_onto_cloud_domain() {
    use PolicyEffect::{Allow, Ask, Deny};

    let cloud_caps: Vec<Capability> = ALL_CAPABILITIES
        .iter()
        .copied()
        .filter(|c| c.domain() == PolicyDomain::CloudDomain)
        .collect();
    let node_caps: Vec<Capability> = ALL_CAPABILITIES
        .iter()
        .copied()
        .filter(|c| c.domain() == PolicyDomain::NodeDomain)
        .collect();
    assert_eq!(cloud_caps.len(), 33);
    assert_eq!(node_caps.len(), 14);

    // Exhaustive non-leakage proof: for EVERY CloudDomain capability × preset × trigger,
    // Off == ProposeOnly == Full == None.
    for &preset in &ALL_BOT_PRESETS {
        for &trigger in &ALL_TRIGGER_KINDS {
            let ctx = bot_ctx(preset, trigger, Some("proj_A"), &["proj_A"]);
            for &cap in &cloud_caps {
                let target = PolicyTarget::for_context(cap, &ctx);
                let none_d = evaluate_policy(&ctx, &target, None);
                let off_d = evaluate_policy(&ctx, &target, Some(NodeCloudControlMode::Off));
                let prop_d = evaluate_policy(&ctx, &target, Some(NodeCloudControlMode::ProposeOnly));
                let full_d = evaluate_policy(&ctx, &target, Some(NodeCloudControlMode::Full));
                assert_eq!(off_d, none_d, "Off leaked onto CloudDomain cap {cap}");
                assert_eq!(prop_d, none_d, "ProposeOnly leaked onto CloudDomain cap {cap}");
                assert_eq!(full_d, none_d, "Full leaked onto CloudDomain cap {cap}");
            }
        }
    }

    // NodeDomain under Off / ProposeOnly / Full for Operator + OwnerChat:
    let op_ctx = bot_ctx(
        BotPreset::Operator,
        TriggerKind::OwnerChat,
        Some("proj_A"),
        &["proj_A"],
    );

    // Off: ALL 14 NodeDomain caps denied with "node_cloud_control_off".
    for &cap in &node_caps {
        let d = evaluate_policy(
            &op_ctx,
            &PolicyTarget::for_context(cap, &op_ctx),
            Some(NodeCloudControlMode::Off),
        );
        assert_eq!(d.effect, Deny, "Off must deny {cap}");
        assert_eq!(d.reason, "node_cloud_control_off");
    }

    // ProposeOnly: AgentExecFull, WorktreeRemove, ToolBrowser, ToolDesktop denied; others allowed.
    for &cap in &node_caps {
        let d = evaluate_policy(
            &op_ctx,
            &PolicyTarget::for_context(cap, &op_ctx),
            Some(NodeCloudControlMode::ProposeOnly),
        );
        match cap {
            Capability::AgentExecFull
            | Capability::WorktreeRemove
            | Capability::ToolBrowser
            | Capability::ToolDesktop => {
                assert_eq!(d.effect, Deny, "ProposeOnly must deny {cap}");
                assert_eq!(d.reason, "node_cloud_control_propose_only");
            }
            _ => assert_eq!(d.effect, Allow, "ProposeOnly must allow {cap} for Operator+OwnerChat"),
        }
    }

    // Full: AgentExecFull allowed, WorktreeRemove asked, ToolBrowser/ToolDesktop still denied by preset!
    assert_eq!(
        evaluate_policy(
            &op_ctx,
            &PolicyTarget::for_context(Capability::AgentExecFull, &op_ctx),
            Some(NodeCloudControlMode::Full),
        )
        .effect,
        Allow
    );
    assert_eq!(
        evaluate_policy(
            &op_ctx,
            &PolicyTarget::for_context(Capability::WorktreeRemove, &op_ctx),
            Some(NodeCloudControlMode::Full),
        )
        .effect,
        Ask
    );
    for cap in [Capability::ToolBrowser, Capability::ToolDesktop] {
        let d = evaluate_policy(
            &op_ctx,
            &PolicyTarget::for_context(cap, &op_ctx),
            Some(NodeCloudControlMode::Full),
        );
        assert_eq!(d.effect, Deny);
        assert_eq!(d.reason, "denied_by_preset");
    }
}

// ---------------------------------------------------------------------------
// 5. Multi-Project Bot Memory Visibility, SOUL.md Cap, & 4,096-Token Budget
// ---------------------------------------------------------------------------

#[test]
fn multi_project_bot_memory_visibility_rules() {
    let projects = vec!["proj_A".to_owned(), "proj_B".to_owned()];

    // 1. OwnerTrusted + Some("proj_A") (in bot_projects): auto-injects bot + proj_A ONLY; reads restricted to proj_A.
    let trusted_scoped = resolve_bot_memory_visibility(
        "bot_1",
        &projects,
        Some("proj_A"),
        TrustClass::OwnerTrusted,
        TriggerKind::OwnerChat,
    );
    assert_eq!(
        trusted_scoped.auto_inject_scopes,
        vec!["bot:bot_1", "project:proj_A"]
    );
    assert_eq!(
        trusted_scoped.allowed_read_scopes,
        vec!["bot:bot_1", "user", "project:proj_A"]
    );
    assert_eq!(
        trusted_scoped.allowed_write_scopes,
        vec!["bot:bot_1", "user", "project:proj_A"]
    );
    assert!(!trusted_scoped.require_proposal_for_bot_write);

    // 2. OwnerTrusted + Some("proj_Z") (NOT in bot_projects): auto-injects bot ONLY; zero project scopes.
    let trusted_unassigned = resolve_bot_memory_visibility(
        "bot_1",
        &projects,
        Some("proj_Z"),
        TrustClass::OwnerTrusted,
        TriggerKind::OwnerChat,
    );
    assert_eq!(trusted_unassigned.auto_inject_scopes, vec!["bot:bot_1"]);
    assert_eq!(
        trusted_unassigned.allowed_read_scopes,
        vec!["bot:bot_1", "user"]
    );
    assert!(!trusted_unassigned
        .allowed_read_scopes
        .contains(&"project:proj_Z".to_owned()));

    // 3. OwnerTrusted + None (unscoped): auto-injects bot ONLY; on-demand read across all bot_projects.
    let trusted_unscoped = resolve_bot_memory_visibility(
        "bot_1",
        &projects,
        None,
        TrustClass::OwnerTrusted,
        TriggerKind::OwnerChat,
    );
    assert_eq!(trusted_unscoped.auto_inject_scopes, vec!["bot:bot_1"]);
    assert_eq!(
        trusted_unscoped.allowed_read_scopes,
        vec!["bot:bot_1", "user", "project:proj_A", "project:proj_B"]
    );
    assert!(!trusted_unscoped.require_proposal_for_bot_write);

    // 4. UntrustedExternal + Some("proj_A"): UNTRUSTED TAKES STRICT PRECEDENCE over conv_project_id!
    let untrusted_scoped = resolve_bot_memory_visibility(
        "bot_1",
        &projects,
        Some("proj_A"),
        TrustClass::UntrustedExternal,
        TriggerKind::ExternalWebhook,
    );
    assert_eq!(untrusted_scoped.auto_inject_scopes, vec!["bot:bot_1"]);
    assert_eq!(untrusted_scoped.allowed_read_scopes, vec!["bot:bot_1"]);
    assert!(untrusted_scoped.allowed_write_scopes.is_empty());
    assert!(untrusted_scoped.require_proposal_for_bot_write);

    // Even if a buggy caller passes (OwnerTrusted, ExternalWebhook), untrusted trigger still wins fail-closed!
    let mismatched_trigger = resolve_bot_memory_visibility(
        "bot_1",
        &projects,
        Some("proj_A"),
        TrustClass::OwnerTrusted,
        TriggerKind::ExternalWebhook,
    );
    assert_eq!(mismatched_trigger.auto_inject_scopes, vec!["bot:bot_1"]);
    assert_eq!(mismatched_trigger.allowed_read_scopes, vec!["bot:bot_1"]);
    assert!(mismatched_trigger.allowed_write_scopes.is_empty());
    assert!(mismatched_trigger.require_proposal_for_bot_write);

    // 5. LookAround: denies user memory & bot writes (`require_proposal_for_bot_write = true`).
    let look_around = resolve_bot_memory_visibility(
        "bot_1",
        &projects,
        Some("proj_A"),
        TrustClass::OwnerTrusted,
        TriggerKind::LookAround,
    );
    assert_eq!(
        look_around.auto_inject_scopes,
        vec!["bot:bot_1", "project:proj_A"]
    );
    assert_eq!(
        look_around.allowed_read_scopes,
        vec!["bot:bot_1", "project:proj_A"]
    );
    assert!(look_around.allowed_write_scopes.is_empty());
    assert!(look_around.require_proposal_for_bot_write);

    // 6. RoomMentionOwner + context helper: excludes `user`, includes `room:ops` read (not write), respects Reader preset!
    let room_reader_ctx = bot_ctx(
        BotPreset::Reader,
        TriggerKind::RoomMentionOwner,
        Some("proj_A"),
        &["proj_A"],
    );
    let room_vis = resolve_bot_memory_visibility_for_context(&room_reader_ctx);
    assert_eq!(
        room_vis.auto_inject_scopes,
        vec!["bot:bot_01JTEST", "project:proj_A"]
    );
    assert_eq!(
        room_vis.allowed_read_scopes,
        vec!["bot:bot_01JTEST", "project:proj_A", "room:ops"]
    );
    // Reader can write `bot:*` only (not `project:*` or `room:*`).
    assert_eq!(room_vis.allowed_write_scopes, vec!["bot:bot_01JTEST"]);
    assert!(!room_vis.require_proposal_for_bot_write);
}

#[test]
fn soul_md_8192_byte_boundary_and_4096_token_prompt_budget_boundary() {
    // Exact 8,192 ASCII bytes -> OK; 8,193 -> SoulTooLarge.
    assert!(validate_soul_md("").is_ok());
    assert!(validate_soul_md(&"a".repeat(SOUL_MD_MAX_BYTES)).is_ok());
    let too_large = validate_soul_md(&"a".repeat(SOUL_MD_MAX_BYTES + 1)).unwrap_err();
    assert_eq!(too_large.code(), "soul_too_large");
    assert_eq!(
        too_large,
        PolicyError::SoulTooLarge {
            actual_bytes: 8_193,
            max_bytes: 8_192,
        }
    );

    // Multi-byte UTF-8 boundary: 2,048 × 4-byte emoji = 8,192 bytes OK; +1 ASCII byte = 8,193 fails!
    let emoji_8192 = "🦀".repeat(2_048);
    assert_eq!(emoji_8192.len(), 8_192);
    assert!(validate_soul_md(&emoji_8192).is_ok());
    let emoji_8193 = format!("{emoji_8192}x");
    assert_eq!(emoji_8193.len(), 8_193);
    assert!(matches!(
        validate_soul_md(&emoji_8193),
        Err(PolicyError::SoulTooLarge {
            actual_bytes: 8_193,
            max_bytes: 8_192
        })
    ));

    // Conservative `ceil(bytes / 3)` token estimation boundaries.
    assert_eq!(estimate_tokens_conservative(0), 0);
    assert_eq!(estimate_tokens_conservative(1), 1);
    assert_eq!(estimate_tokens_conservative(3), 1);
    assert_eq!(estimate_tokens_conservative(4), 2);
    assert_eq!(estimate_tokens_conservative(12_288), 4_096);
    assert_eq!(estimate_tokens_conservative(12_289), 4_097);

    // Separated budgets: persona = base + SOUL (exact 4,096 tokens = 12,288 bytes) with 33 real
    // Proposer tool schemas (24,309 bytes = 8,103 est. tokens <= 12,288 schema ceiling).
    let exact = check_prompt_budget(2_000, 24_309, 10_288, 500);
    assert_eq!(
        exact,
        PromptBudgetOutcome::WithinBudget {
            mandatory_tokens: PROMPT_BUDGET_RESERVE_TOKENS,
            pinned_tokens: 0,
            total_tokens: PROMPT_BUDGET_RESERVE_TOKENS,
            remaining_pinned_tokens: 0,
            max_pinned_memory_bytes: 0,
            allowed_pinned_memory_bytes: 0,
            pinned_memory_truncated: true,
        }
    );
    assert!(exact.is_within_budget());
    assert!(exact.into_result().is_ok());

    // 4,097 persona tokens (12,289 bytes) -> PromptBudgetExceeded even with normal tool schemas!
    let exceeded = check_prompt_budget(2_001, 24_309, 10_288, 0);
    assert_eq!(
        exceeded,
        PromptBudgetOutcome::PromptBudgetExceeded {
            mandatory_tokens: 4_097,
            budget_tokens: 4_096,
            mandatory_bytes: 12_289,
        }
    );
    assert!(exceeded.is_exceeded());
    let err = exceeded.into_result().unwrap_err();
    assert_eq!(err.code(), "prompt_budget_exceeded");

    // Tool schemas have their own 12,288-token ceiling: 36,864 B fits; +1 B fails cleanly.
    assert!(check_prompt_budget(216, BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS * 3, 0, 0).is_within_budget());
    let schema_exceeded = check_prompt_budget(216, BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS * 3 + 1, 0, 0);
    assert_eq!(
        schema_exceeded,
        PromptBudgetOutcome::PromptBudgetExceeded {
            mandatory_tokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS + 1,
            budget_tokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
            mandatory_bytes: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS * 3 + 1,
        }
    );
    assert_eq!(
        schema_exceeded.into_result().unwrap_err().code(),
        "prompt_budget_exceeded"
    );
    // 8 KiB SOUL (8,192 B) + base 216 B = 8,408 B -> 2,803 persona tokens (fits 4,096).
    let soul8k = check_prompt_budget(216, 24_309, 8_192, 0);
    assert_eq!(
        soul8k,
        PromptBudgetOutcome::WithinBudget {
            mandatory_tokens: 2_803,
            pinned_tokens: 0,
            total_tokens: 2_803,
            remaining_pinned_tokens: 1_293,
            max_pinned_memory_bytes: 3_879,
            allowed_pinned_memory_bytes: 0,
            pinned_memory_truncated: false,
        }
    );

    // Partial mandatory usage: persona = 6,000 B (2,000 tokens); pinned fits cleanly without truncation.
    let fits = check_prompt_budget(3_000, 3_000, 3_000, 3_000);
    assert_eq!(
        fits,
        PromptBudgetOutcome::WithinBudget {
            mandatory_tokens: 2_000,
            pinned_tokens: 1_000,
            total_tokens: 3_000,
            remaining_pinned_tokens: 2_096,
            max_pinned_memory_bytes: 6_288,
            allowed_pinned_memory_bytes: 3_000,
            pinned_memory_truncated: false,
        }
    );

    // Partial mandatory usage: oversized pinned memory is truncated to remaining allowance.
    let truncated = check_prompt_budget(3_000, 3_000, 3_000, 7_000);
    assert_eq!(
        truncated,
        PromptBudgetOutcome::WithinBudget {
            mandatory_tokens: 2_000,
            pinned_tokens: 2_096,
            total_tokens: 4_096,
            remaining_pinned_tokens: 2_096,
            max_pinned_memory_bytes: 6_288,
            allowed_pinned_memory_bytes: 6_288,
            pinned_memory_truncated: true,
        }
    );

    // Overflow safety: usize::MAX never panics or wraps around.
    assert!(check_prompt_budget(usize::MAX, 100, 100, 100).is_exceeded());
}

#[test]
fn proposer_owner_schedule_allow_ask_contract_matches_36_docs_26_nodocs() {
    use PolicyEffect::{Allow, Ask, Deny};

    let ctx = bot_ctx(
        BotPreset::Proposer,
        TriggerKind::OwnerSchedule,
        Some("proj_A"),
        &["proj_A"],
    );
    let map = resolve_conversation_tool_effects(&ctx, None);
    assert_eq!(map.len(), CONVERSATION_RUNTIME_TOOLS.len());
    assert_eq!(map.len(), 38);
    assert_eq!(map["bot_item"], Allow);
    assert_eq!(map["agent_answer"], Allow);
    assert_eq!(map["memory_forget"], Deny);
    assert_eq!(map["document_edit"], Ask);
    assert_eq!(map["document_script"], Ask);
    assert_eq!(map["document_upload"], Allow);
    assert_eq!(map["document_links"], Allow);
    assert_eq!(map["memory_save"], Ask);
    assert_eq!(map["cloud_mcp_call"], Ask);
    assert_eq!(map["agent_spawn"], Allow);
    assert_eq!(map["agent_send"], Allow);
    assert_eq!(map["agent_status"], Allow);
    assert_eq!(map["agent_stop"], Allow);
    let allow_or_ask: Vec<&str> = CONVERSATION_RUNTIME_TOOLS
        .iter()
        .copied()
        .filter(|tool| matches!(map[*tool], Allow | Ask))
        .collect();
    assert_eq!(allow_or_ask.len(), 37);
    assert!(!allow_or_ask.contains(&"memory_forget"));
    // 10 registered `DOCUMENT_TOOLS` + 26 non-document tools = 36 with docs; 26 without docs
    // (`document_upload` is allowed in the Rust map but not registered in `pika-conv`).
    let doc_tools = [
        "document_list",
        "document_create",
        "document_read",
        "document_links",
        "document_picture",
        "document_script",
        "document_edit",
        "document_output",
        "document_comments",
        "document_reply",
    ];
    assert_eq!(
        allow_or_ask
            .iter()
            .filter(|tool| doc_tools.contains(tool))
            .count(),
        10
    );
    assert_eq!(
        allow_or_ask
            .iter()
            .filter(|tool| !doc_tools.contains(tool) && **tool != "document_upload")
            .count(),
        26
    );
}

// ---------------------------------------------------------------------------
// 6. Complete RFC-014 §7 Tool-to-Capability Map, Conversation Effects, & Node Bounds
// ---------------------------------------------------------------------------

#[test]
fn every_rfc014_section_7_tool_maps_accurately_and_unknown_tools_fail_closed() {
    use Capability::*;

    // Documents (all 11 + delete)
    assert_eq!(tool_to_capability("document_list", None).unwrap().capabilities(), &[DocList]);
    assert_eq!(tool_to_capability("document_create", None).unwrap().capabilities(), &[DocCreate]);
    for read_tool in ["document_read", "document_links", "document_picture", "document_output", "document_comments"] {
        assert_eq!(tool_to_capability(read_tool, None).unwrap().capabilities(), &[DocRead]);
    }
    assert_eq!(tool_to_capability("document_reply", None).unwrap().capabilities(), &[DocComment]);
    assert_eq!(tool_to_capability("document_upload", None).unwrap().capabilities(), &[DocUpload]);
    assert_eq!(tool_to_capability("document_delete", None).unwrap().capabilities(), &[DocDelete]);

    // Review vs Direct mode on document_edit / document_script
    let review = ToolArgsHint {
        document_mode: Some(DocumentWriteMode::Review),
        ..Default::default()
    };
    let direct = ToolArgsHint {
        document_mode: Some(DocumentWriteMode::Direct),
        ..Default::default()
    };
    assert_eq!(tool_to_capability("document_edit", Some(&review)).unwrap().capabilities(), &[DocPropose]);
    assert_eq!(tool_to_capability("document_edit", Some(&direct)).unwrap().capabilities(), &[DocEdit]);
    assert_eq!(tool_to_capability("document_edit", None).unwrap().capabilities(), &[DocEdit]);
    assert_eq!(tool_to_capability("document_script", Some(&review)).unwrap().capabilities(), &[DocPropose]);
    assert_eq!(tool_to_capability("document_script", Some(&direct)).unwrap().capabilities(), &[DocScript]);
    assert_eq!(tool_to_capability("document_script", None).unwrap().capabilities(), &[DocScript]);

    // Memory & Recall across all 4 scopes AND fail-closed default (`None` -> `User`)
    assert_eq!(
        tool_to_capability("memory_read", None).unwrap().capabilities(),
        &[MemoryUserRead]
    );
    assert_eq!(
        tool_to_capability("memory_save", None).unwrap().capabilities(),
        &[MemoryUserWrite]
    );
    assert_eq!(MemoryScopeKind::parse_scope_key("user"), Some((MemoryScopeKind::User, None)));
    assert_eq!(
        MemoryScopeKind::parse_scope_key("bot:bot_01"),
        Some((MemoryScopeKind::Bot, Some("bot_01")))
    );
    assert_eq!(
        MemoryScopeKind::parse_scope_key("project:proj_A"),
        Some((MemoryScopeKind::Project, Some("proj_A")))
    );
    assert_eq!(
        MemoryScopeKind::parse_scope_key("room:ops"),
        Some((MemoryScopeKind::Room, Some("ops")))
    );
    assert_eq!(MemoryScopeKind::parse_scope_key("bot:"), None);
    assert_eq!(MemoryScopeKind::parse_scope_key("repo:https://github.com/org/repo"), None);

    for (scope, read_cap, write_cap) in [
        (MemoryScopeKind::Bot, MemoryBotRead, MemoryBotWrite),
        (MemoryScopeKind::User, MemoryUserRead, MemoryUserWrite),
        (MemoryScopeKind::Project, MemoryProjectRead, MemoryProjectWrite),
        (MemoryScopeKind::Room, MemoryRoomRead, MemoryRoomWrite),
    ] {
        let hint = ToolArgsHint {
            memory_scope: Some(scope),
            ..Default::default()
        };
        assert_eq!(tool_to_capability("memory_read", Some(&hint)).unwrap().capabilities(), &[read_cap]);
        assert_eq!(tool_to_capability("memory_save", Some(&hint)).unwrap().capabilities(), &[write_cap]);
    }
    assert_eq!(tool_to_capability("memory_forget", None).unwrap().capabilities(), &[MemoryForget]);
    for recall in ["recall_search", "recall_read", "recall_herder"] {
        assert_eq!(tool_to_capability(recall, None).unwrap().capabilities(), &[RecallRead]);
    }

    // Bot Control & Wait (strictly timer | node_online)
    assert_eq!(tool_to_capability("bot_ask", None).unwrap().capabilities(), &[BotReportNeed]);
    assert_eq!(tool_to_capability("bot_propose_memory", None).unwrap().capabilities(), &[BotReportNeed]);
    assert_eq!(
        tool_to_capability("agent_answer", None).unwrap().capabilities(),
        &[Capability::AgentRead]
    );
    assert_eq!(
        tool_to_capability(
            "wait_create",
            Some(&ToolArgsHint {
                wait_kind: Some(WaitKind::Timer),
                ..Default::default()
            })
        )
        .unwrap()
        .capabilities(),
        &[WaitManage]
    );
    assert_eq!(
        tool_to_capability(
            "wait_create",
            Some(&ToolArgsHint {
                wait_kind: Some(WaitKind::NodeOnline),
                ..Default::default()
            })
        )
        .unwrap()
        .capabilities(),
        &[WaitManage, NodeCapabilities]
    );
    assert_eq!(tool_to_capability("wait_cancel", None).unwrap().capabilities(), &[WaitManage]);
    assert_eq!(WaitKind::parse("timer").unwrap(), WaitKind::Timer);
    assert_eq!(WaitKind::parse("node_online").unwrap(), WaitKind::NodeOnline);
    assert!(matches!(
        WaitKind::parse("agent_done"),
        Err(PolicyError::UnsupportedWaitKind { .. })
    ));

    // Rooms, Relay, Web, MCP
    assert_eq!(tool_to_capability("room_read", None).unwrap().capabilities(), &[RoomRead]);
    assert_eq!(tool_to_capability("room_post", None).unwrap().capabilities(), &[RoomPost]);
    assert_eq!(
        tool_to_capability(
            "relay_room",
            Some(&ToolArgsHint {
                relay_room_action: Some(RelayRoomAction::List),
                ..Default::default()
            })
        )
        .unwrap()
        .capabilities(),
        &[RoomList]
    );
    assert_eq!(
        tool_to_capability(
            "relay_room",
            Some(&ToolArgsHint {
                relay_room_action: Some(RelayRoomAction::History),
                ..Default::default()
            })
        )
        .unwrap()
        .capabilities(),
        &[RoomRead]
    );
    assert_eq!(
        tool_to_capability(
            "relay_room",
            Some(&ToolArgsHint {
                relay_room_action: Some(RelayRoomAction::Send),
                ..Default::default()
            })
        )
        .unwrap()
        .capabilities(),
        &[RoomPost]
    );
    assert_eq!(tool_to_capability("relay_list", None).unwrap().capabilities(), &[AgentList]);
    assert_eq!(tool_to_capability("relay_status", None).unwrap().capabilities(), &[RelayStatus]);
    assert_eq!(
        tool_to_capability(
            "relay_send",
            Some(&ToolArgsHint {
                relay_send_target: Some(RelaySendTarget::Room),
                ..Default::default()
            })
        )
        .unwrap()
        .capabilities(),
        &[RoomPost]
    );
    assert_eq!(
        tool_to_capability(
            "relay_send",
            Some(&ToolArgsHint {
                relay_send_target: Some(RelaySendTarget::HumanOrOwnAgent),
                ..Default::default()
            })
        )
        .unwrap()
        .capabilities(),
        &[ActorMessage]
    );
    assert_eq!(
        tool_to_capability(
            "relay_send",
            Some(&ToolArgsHint {
                relay_send_target: Some(RelaySendTarget::BotDm),
                ..Default::default()
            })
        )
        .unwrap(),
        ToolCapability::UnconditionallyDenied {
            reason: "bot_dm_refused_use_room"
        }
    );
    assert_eq!(
        tool_to_capability("mcp__magpie_web_search__web_search", None)
            .unwrap()
            .capabilities(),
        &[ToolWebSearch]
    );
    assert_eq!(tool_to_capability("cloud_mcp_list_tools", None).unwrap().capabilities(), &[ToolMcpList]);
    let mcp_call = tool_to_capability("cloud_mcp_call", None).unwrap();
    assert_eq!(mcp_call.capabilities(), &[ToolMcpCall]);
    assert_eq!(mcp_call.replay_safety(), ReplaySafety::Unsafe);

    // Cloud-to-Node (RFC-015)
    assert_eq!(
        tool_to_capability("node_list", None).unwrap().capabilities(),
        &[NodeList, NodeCapabilities]
    );
    assert_eq!(tool_to_capability("worktree_create", None).unwrap().capabilities(), &[WorktreeCreate]);
    assert_eq!(tool_to_capability("worktree_remove", None).unwrap().capabilities(), &[WorktreeRemove]);
    assert_eq!(
        tool_to_capability(
            "agent_spawn",
            Some(&ToolArgsHint {
                exec_floor: Some(AgentExecFloor::ProposeOnly),
                ..Default::default()
            })
        )
        .unwrap()
        .capabilities(),
        &[AgentSpawn, AgentExecPropose]
    );
    assert_eq!(
        tool_to_capability(
            "agent_spawn",
            Some(&ToolArgsHint {
                exec_floor: Some(AgentExecFloor::Full),
                ..Default::default()
            })
        )
        .unwrap()
        .capabilities(),
        &[AgentSpawn, AgentExecFull]
    );
    assert_eq!(tool_to_capability("agent_send", None).unwrap().capabilities(), &[AgentSend]);
    assert_eq!(tool_to_capability("agent_status", None).unwrap().capabilities(), &[AgentRead]);
    assert_eq!(tool_to_capability("agent_stop", None).unwrap().capabilities(), &[AgentStop]);

    // Local Node tools
    for &tool in LOCAL_NODE_READ_TOOLS {
        assert_eq!(tool_to_capability(tool, None).unwrap().capabilities(), &[AgentExecRead], "{tool}");
    }
    assert!(LOCAL_NODE_READ_TOOLS.contains(&"multi_grep"));
    assert!(LOCAL_NODE_READ_TOOLS.contains(&"fff-multi-grep"));
    assert!(LOCAL_NODE_READ_TOOLS.contains(&"agents_md_lint"));
    assert!(LOCAL_NODE_READ_TOOLS.contains(&"goal_update"));
    assert!(LOCAL_NODE_READ_TOOLS.contains(&"process_list"));
    assert!(LOCAL_NODE_READ_TOOLS.contains(&"process_logs"));
    assert!(LOCAL_NODE_READ_TOOLS.contains(&"process_wait"));

    for &tool in LOCAL_NODE_PROPOSE_TOOLS {
        assert_eq!(tool_to_capability(tool, None).unwrap().capabilities(), &[AgentExecPropose], "{tool}");
    }

    let quota = tool_to_capability("magpie_quota", None).unwrap();
    assert_eq!(quota.capabilities(), &[BotConfigRead, NodeCapabilities]);
    assert!(quota.is_excluded_on_untrusted());

    let council = tool_to_capability("council", None).unwrap();
    assert_eq!(council.capabilities(), &[AgentExecRead]);
    assert!(council.is_opt_in_only());

    assert_eq!(tool_to_capability("agent_browser", None).unwrap().capabilities(), &[ToolBrowser]);
    assert_eq!(tool_to_capability("agent_desktop", None).unwrap().capabilities(), &[ToolDesktop]);

    // `ask_user` unconditionally denied on Bot runs!
    assert_eq!(
        tool_to_capability("ask_user", None).unwrap(),
        ToolCapability::UnconditionallyDenied {
            reason: "ask_user_excluded_on_bot"
        }
    );
    let op_ctx = bot_ctx(BotPreset::Operator, TriggerKind::OwnerChat, None, &[]);
    let ask_decision = evaluate_tool_call(
        &op_ctx,
        "ask_user",
        None,
        &PolicyTarget::for_context(Capability::ConvPost, &op_ctx),
        Some(NodeCloudControlMode::Full),
    )
    .unwrap();
    assert_eq!(ask_decision.effect, PolicyEffect::Deny);
    assert_eq!(ask_decision.reason, "ask_user_excluded_on_bot");

    // `magpie_quota` excluded on untrusted runs!
    let untrusted = bot_ctx(BotPreset::Operator, TriggerKind::ExternalWebhook, None, &[]);
    let quota_untrusted = evaluate_tool_call(
        &untrusted,
        "magpie_quota",
        None,
        &PolicyTarget::for_context(Capability::BotConfigRead, &untrusted),
        Some(NodeCloudControlMode::Full),
    )
    .unwrap();
    assert_eq!(quota_untrusted.effect, PolicyEffect::Deny);
    assert_eq!(quota_untrusted.reason, "excluded_on_untrusted");

    // Unknown tools MUST fail closed with `undeclared_tool_permission`!
    for unknown in ["unknown_tool", "shell_exec", "bot_update_memory", "", "sudo"] {
        let err = tool_to_capability(unknown, None).unwrap_err();
        assert_eq!(err.code(), "undeclared_tool_permission");
        assert_eq!(
            err,
            PolicyError::UndeclaredToolPermission {
                tool_name: unknown.to_owned(),
            }
        );
    }

    // Sanity check ALL_DECLARED_TOOLS covers every conversation tool + every local tool.
    for &tool in CONVERSATION_RUNTIME_TOOLS {
        assert!(ALL_DECLARED_TOOLS.contains(&tool), "missing {tool} in ALL_DECLARED_TOOLS");
    }
}

#[test]
fn bot_item_is_denied_for_look_around_webhook_and_foreign_mention() {
    use PolicyEffect::{Allow, Deny};
    assert_eq!(
        tool_to_capability("bot_item", None).unwrap().capabilities(),
        &[Capability::MemoryBotWrite]
    );
    for trigger in [TriggerKind::OwnerChat, TriggerKind::RoomMentionOwner] {
        let ctx = bot_ctx(BotPreset::Proposer, trigger, Some("proj_A"), &["proj_A"]);
        let map = resolve_conversation_tool_effects(&ctx, Some(NodeCloudControlMode::Full));
        assert_eq!(map["bot_item"], Allow, "{trigger:?}");
    }
    for trigger in [
        TriggerKind::LookAround,
        TriggerKind::ExternalWebhook,
        TriggerKind::RoomMentionNonOwner,
    ] {
        let ctx = bot_ctx(BotPreset::Operator, trigger, Some("proj_A"), &["proj_A"]);
        let map = resolve_conversation_tool_effects(&ctx, Some(NodeCloudControlMode::Full));
        assert_eq!(map["bot_item"], Deny, "{trigger:?}");
    }
}

#[test]
fn resolve_conversation_tool_effects_matches_policy_and_isolates_node_ceiling() {
    use PolicyEffect::{Allow, Ask, Deny};

    let prop_ctx = bot_ctx(
        BotPreset::Proposer,
        TriggerKind::OwnerChat,
        Some("proj_A"),
        &["proj_A"],
    );

    let full_map = resolve_conversation_tool_effects(&prop_ctx, Some(NodeCloudControlMode::Full));
    let off_map = resolve_conversation_tool_effects(&prop_ctx, Some(NodeCloudControlMode::Off));

    assert_eq!(full_map.len(), CONVERSATION_RUNTIME_TOOLS.len());
    assert_eq!(full_map["document_read"], Allow);
    assert_eq!(full_map["document_create"], Allow);
    assert_eq!(full_map["document_edit"], Ask);
    assert_eq!(full_map["document_script"], Ask);
    assert_eq!(full_map["memory_read"], Allow);
    // Default omitted `memory_scope` maps fail-closed to `MemoryUserWrite`:
    // Reader -> Deny, Proposer -> Ask, Operator -> Allow!
    assert_eq!(full_map["memory_save"], Ask);
    assert_eq!(full_map["memory_forget"], Deny);

    let reader_ctx = bot_ctx(
        BotPreset::Reader,
        TriggerKind::OwnerChat,
        Some("proj_A"),
        &["proj_A"],
    );
    let reader_map = resolve_conversation_tool_effects(&reader_ctx, Some(NodeCloudControlMode::Full));
    assert_eq!(reader_map["memory_read"], Allow);
    assert_eq!(reader_map["memory_save"], Deny);

    let op_ctx = bot_ctx(
        BotPreset::Operator,
        TriggerKind::OwnerChat,
        Some("proj_A"),
        &["proj_A"],
    );
    let op_map = resolve_conversation_tool_effects(&op_ctx, Some(NodeCloudControlMode::Full));
    assert_eq!(op_map["memory_read"], Allow);
    assert_eq!(op_map["memory_save"], Allow);
    assert_eq!(full_map["cloud_mcp_list_tools"], Allow);
    assert_eq!(full_map["cloud_mcp_call"], Ask);
    assert_eq!(full_map["wait_create"], Allow);
    assert_eq!(full_map["node_list"], Allow);
    assert_eq!(full_map["worktree_create"], Allow);
    assert_eq!(full_map["agent_spawn"], Allow);
    assert_eq!(full_map["relay_list"], Allow);

    // Under NodeCloudControlMode::Off: all NodeDomain tools become Deny while CloudDomain tools stay identical!
    for node_tool in [
        "node_list",
        "worktree_create",
        "agent_spawn",
        "agent_send",
        "agent_status",
        "agent_stop",
        "relay_list",
    ] {
        assert_eq!(off_map[node_tool], Deny, "{node_tool} must be Deny when node ceiling is Off");
    }
    for cloud_tool in [
        "document_list",
        "document_create",
        "document_read",
        "document_reply",
        "document_edit",
        "memory_read",
        "memory_save",
        "recall_search",
        "bot_ask",
        "wait_create",
        "room_post",
        "relay_send",
        "mcp__magpie_web_search__web_search",
        "cloud_mcp_call",
    ] {
        assert_eq!(
            off_map[cloud_tool], full_map[cloud_tool],
            "NodeCloudControlMode::Off leaked onto CloudDomain tool {cloud_tool}"
        );
    }

    // ExternalWebhook: bot_propose_memory allowed while default user-scope memory_read/memory_save
    // and recall_search are denied (bot:<id> reads pass explicit MemoryScopeKind::Bot)!
    let webhook_ctx = bot_ctx(
        BotPreset::Operator,
        TriggerKind::ExternalWebhook,
        Some("proj_A"),
        &["proj_A"],
    );
    let webhook_map = resolve_conversation_tool_effects(&webhook_ctx, Some(NodeCloudControlMode::Full));
    assert_eq!(webhook_map["bot_propose_memory"], Allow);
    assert_eq!(webhook_map["memory_read"], Deny);
    assert_eq!(webhook_map["memory_save"], Deny);
    assert_eq!(webhook_map["recall_search"], Deny);
    assert_eq!(webhook_map["document_reply"], Allow);
    assert_eq!(webhook_map["document_create"], Deny);
    assert_eq!(webhook_map["document_edit"], Ask);
    assert_eq!(webhook_map["agent_spawn"], Ask);
    assert_eq!(webhook_map["agent_status"], Allow);
    assert_eq!(webhook_map["agent_stop"], Allow);
}

#[test]
fn resolve_concrete_node_bounds_enforces_4_bounds_strict_allow_deny_and_bot_ask_user() {
    // 1. NodeCloudControlMode::Off fails cleanly with NodeCloudControlOff.
    let op_chat = bot_ctx(
        BotPreset::Operator,
        TriggerKind::OwnerChat,
        Some("proj_A"),
        &["proj_A", "proj_B"],
    );
    assert_eq!(
        resolve_concrete_node_bounds(&op_chat, NodeCloudControlMode::Off, None, None, Some(24), &[]),
        Err(PolicyError::NodeCloudControlOff)
    );

    // 2. Reader + OwnerChat + Full -> ReadOnly floor, no propose/mutating tools, ask_user for the Bot, no council.
    let reader_chat = bot_ctx(
        BotPreset::Reader,
        TriggerKind::OwnerChat,
        Some("proj_A"),
        &["proj_A"],
    );
    let reader_bounds = resolve_concrete_node_bounds(
        &reader_chat,
        NodeCloudControlMode::Full,
        Some("/tmp/wt/1".to_owned()),
        Some("alloc_1".to_owned()),
        Some(12),
        &[],
    )
    .unwrap();
    assert_eq!(reader_bounds.exec_floor, AgentExecFloor::ReadOnly);
    assert_eq!(reader_bounds.worktree_path.as_deref(), Some("/tmp/wt/1"));
    assert_eq!(reader_bounds.allocation_id.as_deref(), Some("alloc_1"));
    assert_eq!(reader_bounds.max_turns, Some(12));
    assert!(reader_bounds.allowed_tools.contains(&"read".to_owned()));
    assert!(reader_bounds.allowed_tools.contains(&"multi_grep".to_owned()));
    assert!(reader_bounds.allowed_tools.contains(&"fff-multi-grep".to_owned()));
    assert!(reader_bounds.allowed_tools.contains(&"magpie_quota".to_owned()));
    assert!(reader_bounds.allowed_tools.contains(&"document_read".to_owned()));
    assert!(reader_bounds.allowed_tools.contains(&"document_links".to_owned()));
    assert!(reader_bounds.allowed_tools.contains(&"document_reply".to_owned()));
    assert!(!reader_bounds.allowed_tools.contains(&"write".to_owned()));
    assert!(!reader_bounds.allowed_tools.contains(&"bash".to_owned()));
    assert!(!reader_bounds.allowed_tools.contains(&"document_create".to_owned()));
    assert!(!reader_bounds.allowed_tools.contains(&"document_edit".to_owned()));
    assert!(reader_bounds.allowed_tools.contains(&"ask_user".to_owned()));
    assert!(!reader_bounds.allowed_tools.contains(&"council".to_owned()));
    assert_eq!(
        reader_bounds.allowed_memory_scopes,
        vec!["bot:bot_01JTEST", "user", "project:proj_A"]
    );

    // 3. Operator + OwnerChat + ProposeOnly -> capped to ProposeOnly; Full -> Full.
    let op_prop = resolve_concrete_node_bounds(
        &op_chat,
        NodeCloudControlMode::ProposeOnly,
        None,
        None,
        Some(24),
        &[],
    )
    .unwrap();
    assert_eq!(op_prop.exec_floor, AgentExecFloor::ProposeOnly);
    assert!(op_prop.allowed_tools.contains(&"write".to_owned()));
    assert!(op_prop.allowed_tools.contains(&"bash".to_owned()));
    assert!(!op_prop.allowed_tools.contains(&"council".to_owned()));
    assert!(op_prop.allowed_tools.contains(&"ask_user".to_owned()));

    // Opt-in `council` + attempted `ask_user` + `agent_browser` + `agent_desktop`:
    // `council` and `ask_user` (Bot-controlled Agent) are admitted; `agent_browser` and `agent_desktop` remain excluded!
    let op_full = resolve_concrete_node_bounds(
        &op_chat,
        NodeCloudControlMode::Full,
        None,
        None,
        Some(50),
        &["council", "ask_user", "agent_browser", "agent_desktop"],
    )
    .unwrap();
    assert_eq!(op_full.exec_floor, AgentExecFloor::Full);
    assert!(op_full.allowed_tools.contains(&"council".to_owned()));
    assert!(op_full.allowed_tools.contains(&"ask_user".to_owned()));
    assert!(!op_full.allowed_tools.contains(&"agent_browser".to_owned()));
    assert!(!op_full.allowed_tools.contains(&"agent_desktop".to_owned()));

    // Unknown tool in opt_in_tools fails closed!
    assert!(matches!(
        resolve_concrete_node_bounds(
            &op_chat,
            NodeCloudControlMode::Full,
            None,
            None,
            None,
            &["not_a_real_tool"],
        ),
        Err(PolicyError::UndeclaredToolPermission { .. })
    ));

    // 4. Operator + OwnerDocBatch + Full: AgentExecFull is `Ask` -> `.for_local_node()` turns Ask into Deny -> ProposeOnly!
    let op_doc = bot_ctx(
        BotPreset::Operator,
        TriggerKind::OwnerDocBatch,
        Some("proj_A"),
        &["proj_A"],
    );
    let doc_bounds = resolve_concrete_node_bounds(
        &op_doc,
        NodeCloudControlMode::Full,
        None,
        None,
        None,
        &[],
    )
    .unwrap();
    assert_eq!(doc_bounds.exec_floor, AgentExecFloor::ProposeOnly);

    // 5. Untrusted ExternalWebhook: AgentExecRead is `Ask` -> strict local allow|deny refuses without approval!
    let webhook = bot_ctx(
        BotPreset::Operator,
        TriggerKind::ExternalWebhook,
        Some("proj_A"),
        &["proj_A"],
    );
    assert!(matches!(
        resolve_concrete_node_bounds(&webhook, NodeCloudControlMode::Full, None, None, None, &[]),
        Err(PolicyError::NodeExecutionDenied { .. })
    ));

    // After explicit single-shot owner approval on ExternalWebhook (even requesting Full):
    // `AgentExecFull` stays `Deny` (never promoted!), caps at `ProposeOnly`, memory strictly `["bot:..."]`,
    // and `magpie_quota`, `recall_*`, `memory_save` stay excluded while `ask_user` is admitted for the Bot!
    let approved_webhook = resolve_concrete_node_bounds_after_approval(
        &webhook,
        NodeCloudControlMode::Full,
        AgentExecFloor::Full,
        Some("/tmp/wt/2".to_owned()),
        Some("alloc_2".to_owned()),
        Some(10),
        &["ask_user"],
    )
    .unwrap();
    assert_eq!(approved_webhook.exec_floor, AgentExecFloor::ProposeOnly);
    assert_eq!(
        approved_webhook.allowed_memory_scopes,
        vec!["bot:bot_01JTEST"]
    );
    assert!(!approved_webhook.allowed_tools.contains(&"magpie_quota".to_owned()));
    assert!(!approved_webhook.allowed_tools.contains(&"recall_search".to_owned()));
    assert!(!approved_webhook.allowed_tools.contains(&"memory_save".to_owned()));
    assert!(!approved_webhook.allowed_tools.contains(&"document_create".to_owned()));
    assert!(approved_webhook.allowed_tools.contains(&"ask_user".to_owned()));
    assert!(approved_webhook.allowed_tools.contains(&"memory_read".to_owned()));
    assert!(approved_webhook.allowed_tools.contains(&"document_reply".to_owned()));
}

#[test]
fn principal_urn_and_serde_wire_contracts() {
    let human_json = serde_json::to_string(&Actor::Human).unwrap();
    assert_eq!(human_json, r#"{"kind":"human","id":"owner"}"#);
    assert_eq!(Actor::Human.to_string(), "actor:human:owner");
    assert_eq!(
        PrincipalUrn::parse("actor:human:owner").unwrap().to_actor().unwrap(),
        Actor::Human
    );

    let bot = Actor::bot("bot_01JABCDEF");
    let bot_json = serde_json::to_string(&bot).unwrap();
    assert_eq!(bot_json, r#"{"kind":"bot","id":"bot_01JABCDEF"}"#);
    assert_eq!(bot.to_string(), "actor:bot:bot_01JABCDEF");
    assert_eq!(
        PrincipalUrn::parse("actor:bot:bot_01JABCDEF").unwrap().to_actor().unwrap(),
        bot
    );
    assert!(PrincipalUrn::parse("actor:bot:").is_err());
    assert!(PrincipalUrn::parse("actor:bot:bad/id").is_err());
    assert!(PrincipalUrn::parse("actor:unknown:1").is_err());
}

#[test]
fn evaluate_tool_call_argument_dependent_paths_and_core_error_http_statuses() {
    use PolicyEffect::{Allow, Ask, Deny};

    // 1. Proposer + OwnerChat: `document_edit` Review mode = Allow, Direct mode = Ask.
    let prop_chat = bot_ctx(
        BotPreset::Proposer,
        TriggerKind::OwnerChat,
        Some("proj_A"),
        &["proj_A"],
    );
    let doc_target = PolicyTarget::for_context(Capability::DocEdit, &prop_chat).with_doc_id("doc_1");
    assert_eq!(
        evaluate_tool_call(
            &prop_chat,
            "document_edit",
            Some(&ToolArgsHint {
                document_mode: Some(DocumentWriteMode::Review),
                ..Default::default()
            }),
            &doc_target,
            Some(NodeCloudControlMode::Off),
        )
        .unwrap()
        .effect,
        Allow
    );
    assert_eq!(
        evaluate_tool_call(
            &prop_chat,
            "document_edit",
            Some(&ToolArgsHint {
                document_mode: Some(DocumentWriteMode::Direct),
                ..Default::default()
            }),
            &doc_target,
            Some(NodeCloudControlMode::Off),
        )
        .unwrap()
        .effect,
        Ask
    );

    // 2. Proposer + OwnerDocBatch: Review mode on `this doc` = Allow, on other doc = Ask!
    let prop_doc = bot_ctx(
        BotPreset::Proposer,
        TriggerKind::OwnerDocBatch,
        Some("proj_A"),
        &["proj_A"],
    );
    let review_hint = ToolArgsHint {
        document_mode: Some(DocumentWriteMode::Review),
        ..Default::default()
    };
    assert_eq!(
        evaluate_tool_call(
            &prop_doc,
            "document_script",
            Some(&review_hint),
            &PolicyTarget::for_context(Capability::DocPropose, &prop_doc).with_doc_id("doc_target"),
            None,
        )
        .unwrap()
        .effect,
        Allow
    );
    let other_doc_review = evaluate_tool_call(
        &prop_doc,
        "document_script",
        Some(&review_hint),
        &PolicyTarget::for_context(Capability::DocPropose, &prop_doc).with_doc_id("doc_other"),
        None,
    )
    .unwrap();
    assert_eq!(other_doc_review.effect, Ask);
    assert_eq!(other_doc_review.reason, "other_doc_requires_approval");

    // 3. `wait_create`: `timer` stays Allow under NodeCloudControlMode::Off, while `node_online` is Deny!
    let wait_target = PolicyTarget::for_context(Capability::WaitManage, &prop_chat);
    assert_eq!(
        evaluate_tool_call(
            &prop_chat,
            "wait_create",
            Some(&ToolArgsHint {
                wait_kind: Some(WaitKind::Timer),
                ..Default::default()
            }),
            &wait_target,
            Some(NodeCloudControlMode::Off),
        )
        .unwrap()
        .effect,
        Allow
    );
    let node_online_wait = evaluate_tool_call(
        &prop_chat,
        "wait_create",
        Some(&ToolArgsHint {
            wait_kind: Some(WaitKind::NodeOnline),
            ..Default::default()
        }),
        &wait_target,
        Some(NodeCloudControlMode::Off),
    )
    .unwrap();
    assert_eq!(node_online_wait.effect, Deny);
    assert_eq!(node_online_wait.reason, "node_cloud_control_off");

    // 4. `relay_send` under RoomMentionNonOwner: Room("ops") = Allow, Room("other") = Deny, BotDm = Deny, Human = Deny.
    let room_untrusted = bot_ctx(
        BotPreset::Operator,
        TriggerKind::RoomMentionNonOwner,
        Some("proj_A"),
        &["proj_A"],
    );
    let send_room_hint = ToolArgsHint {
        relay_send_target: Some(RelaySendTarget::Room),
        ..Default::default()
    };
    assert_eq!(
        evaluate_tool_call(
            &room_untrusted,
            "relay_send",
            Some(&send_room_hint),
            &PolicyTarget::for_context(Capability::RoomPost, &room_untrusted).with_room("ops"),
            None,
        )
        .unwrap()
        .effect,
        Allow
    );
    assert_eq!(
        evaluate_tool_call(
            &room_untrusted,
            "relay_send",
            Some(&send_room_hint),
            &PolicyTarget::for_context(Capability::RoomPost, &room_untrusted).with_room("other"),
            None,
        )
        .unwrap()
        .reason,
        "out_of_room_scope"
    );
    assert_eq!(
        evaluate_tool_call(
            &room_untrusted,
            "relay_send",
            Some(&ToolArgsHint {
                relay_send_target: Some(RelaySendTarget::BotDm),
                ..Default::default()
            }),
            &PolicyTarget::new(Capability::ActorMessage),
            None,
        )
        .unwrap()
        .reason,
        "bot_dm_refused_use_room"
    );

    // 5. LookAround conversation tool map & bounds verification.
    let look_ctx = bot_ctx(
        BotPreset::Operator,
        TriggerKind::LookAround,
        Some("proj_A"),
        &["proj_A"],
    );
    let look_map = resolve_conversation_tool_effects(&look_ctx, Some(NodeCloudControlMode::Full));
    assert_eq!(look_map["document_read"], Allow);
    assert_eq!(look_map["document_reply"], Deny);
    assert_eq!(look_map["room_read"], Allow);
    assert_eq!(look_map["room_post"], Deny);
    assert_eq!(look_map["memory_read"], Deny);
    assert_eq!(look_map["memory_save"], Deny);
    assert_eq!(look_map["document_edit"], Deny);
    assert_eq!(look_map["node_list"], Allow);
    assert_eq!(look_map["agent_status"], Allow);
    assert_eq!(look_map["agent_stop"], Allow);
    assert_eq!(look_map["worktree_create"], Deny);
    assert_eq!(look_map["agent_spawn"], Deny);
    assert_eq!(look_map["agent_send"], Deny);

    let look_bounds =
        resolve_concrete_node_bounds(&look_ctx, NodeCloudControlMode::Full, None, None, None, &[])
            .unwrap();
    assert_eq!(look_bounds.exec_floor, AgentExecFloor::ReadOnly);
    assert!(!look_bounds.allowed_tools.contains(&"write".to_owned()));
    assert!(!look_bounds.allowed_tools.contains(&"memory_save".to_owned()));
    assert!(!look_bounds.allowed_tools.contains(&"document_reply".to_owned()));

    // 6. PolicyError -> CoreError HTTP status mapping.
    let e_soul: pika_core::CoreError = PolicyError::SoulTooLarge {
        actual_bytes: 8_193,
        max_bytes: 8_192,
    }
    .into();
    assert_eq!(e_soul.http_status(), 400);

    let e_budget: pika_core::CoreError = PolicyError::PromptBudgetExceeded {
        mandatory_tokens: 4_097,
        budget_tokens: 4_096,
        mandatory_bytes: 12_289,
    }
    .into();
    assert_eq!(e_budget.http_status(), 400);

    let e_undecl: pika_core::CoreError = PolicyError::UndeclaredToolPermission {
        tool_name: "bad".to_owned(),
    }
    .into();
    assert_eq!(e_undecl.http_status(), 403);

    let e_off: pika_core::CoreError = PolicyError::NodeCloudControlOff.into();
    assert_eq!(e_off.http_status(), 403);

    let e_dm: pika_core::CoreError = PolicyError::BotDmRefused.into();
    assert_eq!(e_dm.http_status(), 403);
}
