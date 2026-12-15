const mongoose = require('mongoose');
const plansConfig = require('../config/plans');
const { Membership, Project, Task, Organisation, UsageRecord } = require('../models');

/**
 * Resolve active organisation membership for plan/usage requests.
 * Respects explicit ?orgId= or x-org-id header for multi-workspace users.
 */
const resolveActiveOrgMembership = async (req) => {
  const requestedOrgId = req.query.orgId || req.headers['x-org-id'];

  if (requestedOrgId) {
    if (!mongoose.Types.ObjectId.isValid(requestedOrgId)) {
      const err = new Error('Invalid organisation ID format.');
      err.statusCode = 400;
      throw err;
    }

    const membership = await Membership.findOne({
      orgId: requestedOrgId,
      userId: req.user._id,
    });

    if (!membership) {
      const err = new Error('Access denied. You do not belong to the specified organisation.');
      err.statusCode = 403;
      throw err;
    }

    return membership;
  }

  return Membership.findOne({ userId: req.user._id }).sort({ createdAt: 1 });
};

/**
 * GET /api/plans
 * --------------
 * Returns subscription plan tiers and highlights the current organisation's plan.
 */
const getPlans = async (req, res, next) => {
  try {
    let currentPlan = 'free';
    let organisation = null;

    const membership = await resolveActiveOrgMembership(req);
    if (membership) {
      const org = await Organisation.findById(membership.orgId);
      if (org) {
        currentPlan = org.plan || 'free';
        organisation = {
          id: org._id,
          _id: org._id,
          name: org.name,
          plan: currentPlan,
        };
      }
    }

    res.status(200).json({
      success: true,
      currentPlan,
      organisation,
      plans: plansConfig.map((p) => ({
        ...p,
        limits: {
          maxMembers: Number.isFinite(p.limits.maxMembers) ? p.limits.maxMembers : null,
          maxProjects: Number.isFinite(p.limits.maxProjects) ? p.limits.maxProjects : null,
          unlimitedMembers: !Number.isFinite(p.limits.maxMembers),
          unlimitedProjects: !Number.isFinite(p.limits.maxProjects),
        },
      })),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/usage
 * --------------
 * Returns preliminary resource usage counts from MongoDB compared to plan quotas.
 */
const getUsage = async (req, res, next) => {
  try {
    const membership = await resolveActiveOrgMembership(req);
    if (!membership) {
      return res.status(200).json({
        success: true,
        status: 'preliminary',
        message: 'No active organisation found.',
        notice: 'No active organisation found.',
        usage: {
          members: { label: 'Team Members', used: 0, limit: 5, unlimited: false },
          projects: { label: 'Active Projects', used: 0, limit: 3, unlimited: false },
          tasks: { label: 'Total Tasks', used: 0, limit: 'Unlimited', unlimited: true },
          membersCount: 0,
          projectsCount: 0,
          tasksCount: 0,
        },
      });
    }

    const orgId = membership.orgId;
    const org = await Organisation.findById(orgId);
    const planId = org?.plan || 'free';
    const activePlan = plansConfig.find((p) => p.id === planId) || plansConfig[0];

    const [membersCount, projectsCount, tasksCount] = await Promise.all([
      Membership.countDocuments({ orgId }),
      Project.countDocuments({ orgId }),
      Task.countDocuments({ orgId }),
    ]);

    const unlimitedMembers = !Number.isFinite(activePlan.limits.maxMembers);
    const unlimitedProjects = !Number.isFinite(activePlan.limits.maxProjects);
    const maxMembers = unlimitedMembers ? null : activePlan.limits.maxMembers;
    const maxProjects = unlimitedProjects ? null : activePlan.limits.maxProjects;

    // Check for any recorded metered usage in UsageRecord
    const rawUsageRecords = await UsageRecord.find({ orgId }).sort({ createdAt: -1 }).limit(10);

    const notice =
      'Usage tracking reflects active database resource tallies. Automated period metering will be expanded with billing integrations.';

    res.status(200).json({
      success: true,
      status: 'preliminary',
      message: notice,
      notice,
      organisation: org
        ? {
            id: org._id,
            _id: org._id,
            name: org.name,
            plan: planId,
          }
        : null,
      plan: {
        id: activePlan.id,
        name: activePlan.name,
        limits: {
          maxMembers,
          maxProjects,
          unlimitedMembers,
          unlimitedProjects,
        },
      },
      usage: {
        members: {
          label: 'Team Members',
          used: membersCount,
          limit: unlimitedMembers ? 'Unlimited' : maxMembers,
          unlimited: unlimitedMembers,
        },
        projects: {
          label: 'Active Projects',
          used: projectsCount,
          limit: unlimitedProjects ? 'Unlimited' : maxProjects,
          unlimited: unlimitedProjects,
        },
        tasks: {
          label: 'Total Tasks',
          used: tasksCount,
          limit: 'Unlimited',
          unlimited: true,
        },
        membersCount,
        maxMembers,
        projectsCount,
        maxProjects,
        tasksCount,
      },
      records: rawUsageRecords,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getPlans,
  getUsage,
};
