import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';

class RothGrantCampaignsModule extends StatefulWidget {
  const RothGrantCampaignsModule({super.key});

  @override
  State<RothGrantCampaignsModule> createState() =>
      _RothGrantCampaignsModuleState();
}

class _RothGrantCampaignsModuleState extends State<RothGrantCampaignsModule> {
  final _functions = FirebaseFunctions.instance;
  final _db = FirebaseFirestore.instance;
  final _name = TextEditingController();
  final _description = TextEditingController();
  final _amount = TextEditingController(text: '10');
  final _individualUid = TextEditingController();
  final _individualAmount = TextEditingController(text: '10');
  final _individualReason = TextEditingController();
  final _individualReference = TextEditingController();
  final Map<String, String> _individualGrantIdsBySignature = {};
  final List<QueryDocumentSnapshot<Map<String, dynamic>>> _grantHistory = [];
  DocumentSnapshot<Map<String, dynamic>>? _grantHistoryCursor;
  bool _grantHistoryLoading = false;
  bool _grantHistoryHasMore = true;
  String? _grantHistoryError;
  bool _refreshGrantHistoryAfterLoad = false;
  String? _campaignId;
  String? _campaignCreatedBy;
  String? _dryRunBy;
  String? _campaignApprovedBy;
  Map<String, dynamic>? _dryRun;
  bool _busy = false;
  String? _message;

  @override
  void initState() {
    super.initState();
    _loadGrantHistory(reset: true);
  }

  @override
  void dispose() {
    _name.dispose();
    _description.dispose();
    _amount.dispose();
    _individualUid.dispose();
    _individualAmount.dispose();
    _individualReason.dispose();
    _individualReference.dispose();
    super.dispose();
  }

  Future<void> _loadGrantHistory({bool reset = false}) async {
    if (_grantHistoryLoading) {
      if (reset) _refreshGrantHistoryAfterLoad = true;
      return;
    }
    if (!reset && !_grantHistoryHasMore) return;
    setState(() {
      _grantHistoryLoading = true;
      _grantHistoryError = null;
      if (reset) {
        _grantHistory.clear();
        _grantHistoryCursor = null;
        _grantHistoryHasMore = true;
      }
    });
    try {
      var query = _db
          .collection('rothAdminGrants')
          .orderBy('createdAt', descending: true)
          .limit(25);
      final cursor = _grantHistoryCursor;
      if (cursor != null) query = query.startAfterDocument(cursor);
      final page = await query.get();
      if (!mounted) return;
      setState(() {
        _grantHistory.addAll(page.docs);
        if (page.docs.isNotEmpty) _grantHistoryCursor = page.docs.last;
        _grantHistoryHasMore = page.docs.length == 25;
      });
    } on FirebaseException catch (error) {
      if (mounted) setState(() => _grantHistoryError = error.message);
    } finally {
      final refresh = _refreshGrantHistoryAfterLoad;
      _refreshGrantHistoryAfterLoad = false;
      if (mounted) {
        setState(() => _grantHistoryLoading = false);
        if (refresh) unawaited(_loadGrantHistory(reset: true));
      }
    }
  }

  Future<Map<String, dynamic>> _call(
      String name, Map<String, dynamic> data) async {
    final result = await _functions.httpsCallable(name).call(data);
    return Map<String, dynamic>.from(result.data as Map? ?? const {});
  }

  Future<void> _create() async {
    final amount = double.tryParse(_amount.text.trim());
    if (_name.text.trim().isEmpty || amount == null || amount <= 0) {
      setState(
          () => _message = 'Enter a campaign name and a valid Roth amount.');
      return;
    }
    setState(() {
      _busy = true;
      _message = null;
    });
    try {
      final result = await _call('createRothGrantCampaign', {
        'name': _name.text.trim(),
        'description': _description.text.trim(),
        'rothPerUser': amount,
        'recipientScope': 'active_customers',
      });
      setState(() {
        _campaignId = '${result['campaignId']}';
        _campaignCreatedBy = '${result['createdBy'] ?? ''}';
        _dryRun = null;
        _dryRunBy = null;
        _campaignApprovedBy = null;
        _message = 'Campaign created. Preview the recipient list before approval.';
      });
    } on FirebaseFunctionsException catch (error) {
      setState(() => _message = error.message ?? 'Campaign creation failed.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _grantIndividual() async {
    final uid = _individualUid.text.trim();
    final amount = double.tryParse(_individualAmount.text.trim());
    final reason = _individualReason.text.trim();
    if (uid.isEmpty || amount == null || amount <= 0 || reason.isEmpty) {
      setState(
          () => _message = 'Enter the user account reference, amount and reason.');
      return;
    }
    if (amount > 1000000) {
      setState(() => _message =
          'Individual grants are limited to 1,000,000 Roth.');
      return;
    }
    final reference = _individualReference.text.trim();
    final signature =
        '$uid:${amount.toStringAsFixed(2)}:$reason:$reference';
    final confirmed = await showDialog<bool>(
          context: context,
          builder: (context) => AlertDialog(
            title: const Text('Confirm individual Roth grant'),
            content: Text(
                'Add $amount Roth to the account ending ${_accountEnding(uid)}?\n\nMaximum individual grant: 1,000,000 Roth.\n\nReason: $reason\n\nThis records the grant in the financial history.'),
            actions: [
              TextButton(
                  onPressed: () => Navigator.pop(context, false),
                  child: const Text('Cancel')),
              FilledButton(
                  onPressed: () => Navigator.pop(context, true),
                  child: const Text('Confirm grant')),
            ],
          ),
        ) ??
        false;
    if (!confirmed) return;
    setState(() {
      _busy = true;
      _message = null;
    });
    final grantId = _individualGrantIdsBySignature.putIfAbsent(
      signature,
      () => 'admin_${DateTime.now().toUtc().microsecondsSinceEpoch}',
    );
    try {
      await _call('adminGrantRothToUser', {
        'grantId': grantId,
        'recipientUid': uid,
        'amountRoth': amount,
        'reason': reason,
        'reference': reference,
      });
      _individualGrantIdsBySignature.remove(signature);
      setState(() => _message =
          'Roth grant recorded and added to the grant history.');
      await _loadGrantHistory(reset: true);
    } on FirebaseFunctionsException catch (error) {
      final message = switch (error.code) {
        'unauthenticated' =>
          'Admin sign-in expired. Sign in again. No Roth was credited.',
        'permission-denied' =>
          'Your Admin role cannot issue Roth. No Roth was credited.',
        'already-exists' =>
          'This request reference was already used for different details. Check the grant history before trying again.',
        _ => 'Grant result could not be confirmed. Retry with the same details; this prevents the Roth from being added twice.',
      };
      setState(() => _message = message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _runDryRun() async {
    final id = _campaignId;
    if (id == null) return;
    setState(() {
      _busy = true;
      _message = null;
    });
    try {
      final result = await _call('dryRunRothGrantCampaign', {'campaignId': id});
      setState(() {
        _dryRun = result;
        _campaignCreatedBy = '${result['createdBy'] ?? _campaignCreatedBy ?? ''}';
        _dryRunBy = '${result['dryRunBy'] ?? ''}';
        _campaignApprovedBy = null;
        _message = 'Recipient preview complete. No Roth was issued and no balances changed.';
      });
    } on FirebaseFunctionsException catch (error) {
      setState(() => _message = error.message ?? 'Could not prepare the recipient preview.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _approve() async {
    final id = _campaignId;
    if (id == null) return;
    final currentUid = FirebaseAuth.instance.currentUser?.uid;
    if (_dryRunBy == null || _dryRunBy!.isEmpty ||
        currentUid == _dryRunBy || currentUid == _campaignCreatedBy) {
      setState(() => _message =
          'A different Finance Admin must review and approve this recipient preview.');
      return;
    }
    final confirmed = await showDialog<bool>(
          context: context,
          builder: (context) => AlertDialog(
            title: const Text('Approve Roth campaign'),
            content: Text(
              'Campaign owner: ${_adminActorLabel(_campaignCreatedBy)}\nPreview prepared by: ${_adminActorLabel(_dryRunBy)}\nYour Admin account: ${_adminActorLabel(currentUid)}\n\nCheck the number of recipients and total Roth amount. This preview is tied to the exact recipient list; create a new preview if the campaign changes.',
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context, false),
                child: const Text('Cancel'),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(context, true),
                child: const Text('Approve campaign'),
              ),
            ],
          ),
        ) ??
        false;
    if (!confirmed || !mounted) return;
    setState(() {
      _busy = true;
      _message = null;
    });
    try {
      final result = await _call('approveRothGrantCampaign', {'campaignId': id});
      setState(() {
        _campaignApprovedBy = '${result['approvedBy'] ?? ''}';
        _message = 'A second Finance Admin approved the campaign.';
      });
    } on FirebaseFunctionsException catch (error) {
      setState(() => _message = error.message ?? 'Approval failed.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _execute() async {
    final id = _campaignId;
    final dryRun = _dryRun;
    if (id == null || dryRun == null || _campaignApprovedBy == null ||
        _campaignApprovedBy!.isEmpty) {
      setState(() => _message =
          'A second Finance Admin must approve this recipient preview before any Roth is issued.');
      return;
    }
    final count = dryRun['eligibleRecipients'] ?? 0;
    final total = dryRun['estimatedRothLiability'] ?? 0;
    final confirmed = await showDialog<bool>(
          context: context,
          builder: (context) => AlertDialog(
            title: const Text('Issue Roth to campaign recipients?'),
            content: Text(
                'This will issue ${_amount.text} Roth to each of $count eligible users.\n\nTotal Roth to be issued: $total Roth.\n\nThis changes user balances. It cannot be undone directly; corrections require a separately recorded reversal.'),
            actions: [
              TextButton(
                  onPressed: () => Navigator.pop(context, false),
                  child: const Text('Cancel')),
              FilledButton(
                  onPressed: () => Navigator.pop(context, true),
                  child: const Text('Issue Roth')),
            ],
          ),
        ) ??
        false;
    if (!confirmed) return;
    setState(() {
      _busy = true;
      _message = null;
    });
    try {
      final result =
          await _call('executeRothGrantCampaign', {'campaignId': id});
      setState(() => _message =
          'Granting complete: ${result['granted']} users received Roth; ${result['failures']} could not be processed.');
    } on FirebaseFunctionsException catch (error) {
      setState(() => _message = error.message ?? 'Execution failed.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _reconcile() async {
    final id = _campaignId;
    if (id == null) return;
    setState(() => _busy = true);
    try {
      final result =
          await _call('reconcileRothGrantCampaign', {'campaignId': id});
      setState(() => _message = result['ok'] == true
          ? 'Grant records match.'
          : 'Grant records do not match. Stop and investigate before continuing.');
    } on FirebaseFunctionsException catch (error) {
      setState(() => _message = error.message ?? 'Could not check grant records.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _retryFailed() async {
    final id = _campaignId;
    if (id == null) return;
    setState(() => _busy = true);
    try {
      final result = await _call(
          'executeRothGrantCampaign', {'campaignId': id, 'retryFailed': true});
      setState(() => _message =
          'Retry complete: ${result['granted']} users received Roth; ${result['failures']} could not be processed.');
    } on FirebaseFunctionsException catch (error) {
      setState(() => _message = error.message ?? 'Retry failed.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _cancel() async {
    final id = _campaignId;
    if (id == null) return;
    setState(() => _busy = true);
    try {
      await _call('cancelRothGrantCampaign', {'campaignId': id});
      setState(() => _message = 'Campaign cancelled.');
    } on FirebaseFunctionsException catch (error) {
      setState(() => _message = error.message ?? 'Cancellation failed.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Text('Roth group grants',
            style: TextStyle(fontSize: 24, fontWeight: FontWeight.w700)),
        const SizedBox(height: 8),
        const Text(
            'One-time, server-authorised gifts for eligible active CIRCUM users. Dry run and approval are required before any balance changes.'),
        const SizedBox(height: 20),
        const Text('Issue Roth to one user',
            style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600)),
        const SizedBox(height: 8),
        TextField(
            controller: _individualUid,
            decoration: const InputDecoration(labelText: 'User account reference', helperText: 'Copy the account reference from the Users page')),
        const SizedBox(height: 8),
        TextField(
            controller: _individualAmount,
            keyboardType: const TextInputType.numberWithOptions(decimal: true),
            decoration: const InputDecoration(
                labelText: 'Roth amount',
                helperText: 'Individual grants: maximum 1,000,000 Roth')),
        const SizedBox(height: 8),
        TextField(
            controller: _individualReason,
            decoration: const InputDecoration(labelText: 'Reason for this grant')),
        const SizedBox(height: 8),
        TextField(
            controller: _individualReference,
            decoration: const InputDecoration(
                labelText: 'Optional note or reference')),
        const SizedBox(height: 8),
        FilledButton.icon(
            onPressed: _busy ? null : _grantIndividual,
            icon: const Icon(Icons.person_add_alt_1),
            label: const Text('Grant Roth to user')),
        const Divider(height: 32),
        const Text('Give Roth to a group',
            style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600)),
        const SizedBox(height: 8),
        TextField(
            controller: _name,
            decoration: const InputDecoration(labelText: 'Campaign name')),
        const SizedBox(height: 12),
        TextField(
            controller: _description,
            decoration: const InputDecoration(labelText: 'Description')),
        const SizedBox(height: 12),
        TextField(
            controller: _amount,
            keyboardType: const TextInputType.numberWithOptions(decimal: true),
            decoration:
                const InputDecoration(labelText: 'Roth for each eligible user')),
        const SizedBox(height: 16),
        Wrap(spacing: 10, runSpacing: 10, children: [
          FilledButton.icon(
              onPressed: _busy ? null : _create,
              icon: const Icon(Icons.add),
              label: const Text('Create campaign')),
          OutlinedButton.icon(
              onPressed: _busy ? null : _runDryRun,
              icon: const Icon(Icons.science),
              label: const Text('Preview recipients')),
          OutlinedButton.icon(
              onPressed: _busy || _dryRun == null ? null : _approve,
              icon: const Icon(Icons.verified),
              label: const Text('Approve')),
          FilledButton.icon(
              onPressed: _busy || _dryRun == null || _campaignApprovedBy == null
                  ? null
                  : _execute,
              icon: const Icon(Icons.play_arrow),
              label: const Text('Issue Roth to recipients')),
          OutlinedButton.icon(
              onPressed: _busy || _campaignId == null ? null : _retryFailed,
              icon: const Icon(Icons.replay),
              label: const Text('Retry unsuccessful grants')),
          OutlinedButton.icon(
              onPressed: _busy || _campaignId == null ? null : _reconcile,
              icon: const Icon(Icons.rule),
              label: const Text('Check grant records')),
          TextButton.icon(
              onPressed: _busy || _campaignId == null ? null : _cancel,
              icon: const Icon(Icons.cancel_outlined),
              label: const Text('Cancel')),
        ]),
        if (_campaignId != null) ...[
          const SizedBox(height: 16),
          const Text('Campaign selected.'),
        ],
        if (_dryRun != null) ...[
          const SizedBox(height: 16),
          Card(
              child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                            'Would receive Roth: ${_displayAdminValue(_dryRun!['eligibleRecipients'], fallback: '0 users')}'),
                        Text(
                            'Not eligible: ${_displayAdminValue(_dryRun!['excludedRecipients'], fallback: '0 users')}'),
                        Text(
                            'Total Roth to be issued: ${_displayAdminValue(_dryRun!['estimatedRothLiability'], fallback: 'Not available')} Roth'),
                        Text(
                            'Recipient list: Fixed for this preview'),
                        Text('Preview prepared by: ${_adminActorLabel(_dryRunBy)}'),
                        Text('Campaign owner: ${_adminActorLabel(_campaignCreatedBy)}'),
                        Text('Second approval: ${_adminActorLabel(_campaignApprovedBy, fallback: 'Required before Roth can be issued')}'),
                      ]))),
        ],
        if (_message != null) ...[
          const SizedBox(height: 16),
          Text(_message!,
              style: TextStyle(color: Theme.of(context).colorScheme.primary)),
        ],
        const SizedBox(height: 28),
        const Text('Individual grant history',
            style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
        const SizedBox(height: 8),
        if (_grantHistoryError != null)
          const Text('Grant history is temporarily unavailable.'),
        if (_grantHistory.isEmpty && _grantHistoryLoading)
          const LinearProgressIndicator(),
        if (_grantHistory.isEmpty &&
            !_grantHistoryLoading &&
            _grantHistoryError == null)
          const Text('No individual grants recorded.'),
        for (final grant in _grantHistory)
          ListTile(
            title: Text(
              '${_displayAdminValue(grant.data()['amountRoth'], fallback: 'Amount not recorded')} Roth · ${_grantHistoryStatus(grant.data()['status'])}',
            ),
            subtitle: Text(
              'Recipient ${_maskedGrantRecipient(grant.data()['recipientUid'])} · Reason: ${_displayAdminValue(grant.data()['reason'], fallback: 'Not recorded')} · ${_hasGrantReference(grant.data()['transactionId']) ? 'Grant reference saved' : 'Grant reference pending'}',
              maxLines: 3,
            ),
            isThreeLine: true,
          ),
        if (_grantHistoryHasMore)
          Align(
            alignment: Alignment.centerLeft,
            child: OutlinedButton.icon(
              onPressed: _grantHistoryLoading
                  ? null
                  : () => _loadGrantHistory(),
              icon: _grantHistoryLoading
                  ? const SizedBox(
                      width: 16,
                      height: 16,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.expand_more),
              label: const Text('Load more grants'),
            ),
          ),
        const SizedBox(height: 28),
        const Text('Recent campaigns',
            style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
        StreamBuilder<QuerySnapshot<Map<String, dynamic>>>(
          stream: _db
              .collection('rothGrantCampaigns')
              .orderBy('createdAt', descending: true)
              .limit(25)
              .snapshots(),
          builder: (context, snapshot) {
            if (snapshot.hasError) {
              return const Text('Campaign history unavailable.');
            }
            if (!snapshot.hasData) {
              return const LinearProgressIndicator();
            }
            return Column(
                children: snapshot.data!.docs.map((doc) {
              final data = doc.data();
              return ListTile(
                  title: Text(_displayAdminValue(data['name'],
                      fallback: 'Untitled campaign')),
                  subtitle: Text(
                      '${_grantHistoryStatus(data['status'])} · ${data['estimatedRecipients'] ?? 0} recipients'),
                  onTap: () => setState(() {
                        _campaignId = doc.id;
                        _dryRun = null;
                      }));
            }).toList());
          },
        ),
      ],
    );
  }
}

String _grantHistoryStatus(Object? value) {
  final status = value?.toString().trim().toLowerCase() ?? '';
  return switch (status) {
    'completed' => 'Completed',
    'approved' => 'Approved',
    'pending' => 'Pending',
    'queued' => 'Queued',
    'failed' => 'Failed',
    'cancelled' => 'Cancelled',
    'draft' => 'Draft',
    'unknown' || '' => 'Status not provided',
    'partially_completed' => 'Partly completed',
    'processing' => 'Being processed',
    'awaiting_approval' => 'Awaiting approval',
    'reconciling' => 'Checking records',
    _ => 'In progress',
  };
}

String _displayAdminValue(Object? value, {String fallback = 'Not available'}) {
  final text = value?.toString().trim() ?? '';
  if (text.isEmpty ||
      text.toLowerCase() == 'null' ||
      text.toLowerCase() == 'undefined') {
    return fallback;
  }
  return text;
}

String _maskedGrantRecipient(Object? value) {
  final id = value?.toString().trim() ?? '';
  if (id.isEmpty || id == 'null' || id == 'unknown') return 'Not provided';
  return 'account ending ${_accountEnding(id)}';
}

String _adminActorLabel(Object? value,
    {String fallback = 'Not available'}) {
  final text = _displayAdminValue(value, fallback: fallback);
  if (text == fallback || text.contains('@')) return text;
  return 'Admin account ending ${_accountEnding(text)}';
}

String _accountEnding(String value) =>
    value.substring(value.length > 4 ? value.length - 4 : 0);

bool _hasGrantReference(Object? value) {
  final reference = value?.toString().trim() ?? '';
  return reference.isNotEmpty && reference != 'null' && reference != 'pending';
}
