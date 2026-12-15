const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const plansConfig = require('../config/plans');
const { Project, Membership, Organisation, Task, Comment } = require('../models');
const { parsePagination, formatPaginatedResponse, escapeRegex } = require('../utils/pagination');
const { createNotification } = require('../services/notificationService');
const { logActivity } = require('../services/activityLog.service');
const { uploadDir } = require('../middleware/uploadMiddleware');

/**
 * GET /api/projects
 * -----------------
 * Lists all projects for the authenticated user's organisation with:
 * - Pagination (?page=1&limit=10)
 * - Search (?search=keyword in name or description)
 * - Filtering (?status=Planning|In Progress|Completed)
 * - Sorting (?sortBy=createdAt|name|deadline&sortOrder=asc|desc)
 *
 * Scoped strictly to the authenticated user's verified organisation.
 */
const getProjects = async (req, res, next) => {
  try {
    let targetOrgIds = [];

    // 1. If a specific orgId was requested via query or header, verify access
    const requestedOrgId = req.query.orgId || req.headers['x-org-id'];

    if (requestedOrgId) {
      if (!mongoose.Types.ObjectId.isValid(requestedOrgId)) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid organisation ID format.' },
        });
      }

      const membership = await Membership.findOne({
        orgId: requestedOrgId,
        userId: req.user._id,
      });

      if (!membership) {
        return res.status(403).json({
          success: false,
          error: { message: 'Access denied. You do not belong to this organisation.' },
        });
      }

      targetOrgIds = [requestedOrgId];
    } else {
      // 2. Default: fetch all organisations the authenticated user belongs to
      const userMemberships = await Membership.find({ userId: req.user._id });
      targetOrgIds = userMemberships.map((m) => m.orgId);
    }

    // Build scoped query filter
    const filter = {
      orgId: { $in: targetOrgIds },
    };

    // Filter by status if provided
    if (req.query.status && ['Planning', 'In Progress', 'Completed', 'On Hold'].includes(req.query.status)) {
      filter.status = req.query.status;
    }

    // Keyword search in project name or description
    if (req.query.search && typeof req.query.search === 'string' && req.query.search.trim()) {
      const sanitizedSearch = escapeRegex(req.query.search.trim());
      filter.$or = [
        { name: { $regex: sanitizedSearch, $options: 'i' } },
        { description: { $regex: sanitizedSearch, $options: 'i' } },
      ];
    }

    // Sorting
    const allowedSortFields = ['createdAt', 'name', 'deadline', 'status'];
    const sortBy = allowedSortFields.includes(req.query.sortBy) ? req.query.sortBy : 'createdAt';
    const sortOrder = req.query.sortOrder === 'asc' ? 1 : -1;
    const sort = { [sortBy]: sortOrder };

    // Pagination
    const { page, limit, skip } = parsePagination(req.query, 10, 50);

    const [totalItems, projects] = await Promise.all([
      Project.countDocuments(filter),
      Project.find(filter)
        .populate('teamMembers', 'name email role')
        .populate('createdBy', 'name email')
        .sort(sort)
        .skip(skip)
        .limit(limit),
    ]);

    // Format response with both `data` and `projects` (for backward compatibility with existing tests/UI)
    res.status(200).json(
      formatPaginatedResponse({
        data: projects,
        totalItems,
        page,
        limit,
        extra: {
          count: projects.length,
          projects,
        },
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/projects
 * ------------------
 * Creates a new project in the user's organisation.
 * Rules:
 * - Only authenticated users.
 * - Only owner, admin, or project manager can create.
 * - Only verified members of the organisation can be assigned.
 * - createdBy is derived from req.user._id (never trusted from body).
 */
const createProject = async (req, res, next) => {
  try {
    const { name, description = '', deadline, status = 'Planning', teamMembers = [], orgId } = req.body;

    // 1. Validate Project Name
    if (!name || typeof name !== 'string' || name.trim().length < 2) {
      return res.status(400).json({
        success: false,
        error: { message: 'Project name is required (at least 2 characters).' },
      });
    }

    // 2. Validate Status
    const allowedStatuses = ['Planning', 'In Progress', 'Completed', 'On Hold'];
    if (status && !allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        error: { message: `Invalid status. Must be one of: ${allowedStatuses.join(', ')}` },
      });
    }

    // 3. Determine target Organisation & verify user role
    const targetOrgId = orgId || req.headers['x-org-id'];
    let membership;

    if (targetOrgId) {
      if (!mongoose.Types.ObjectId.isValid(targetOrgId)) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid organisation ID format.' },
        });
      }

      membership = await Membership.findOne({
        orgId: targetOrgId,
        userId: req.user._id,
      });

      if (!membership) {
        return res.status(403).json({
          success: false,
          error: { message: 'Access denied. You do not belong to the specified organisation.' },
        });
      }
    } else {
      // Find user's primary/first organisation where they have elevated rights
      membership = await Membership.findOne({
        userId: req.user._id,
        role: { $in: ['owner', 'admin', 'manager'] },
      });

      if (!membership) {
        // Fallback to any organisation they belong to
        membership = await Membership.findOne({ userId: req.user._id });
      }

      if (!membership) {
        return res.status(400).json({
          success: false,
          error: { message: 'No active organisation found for your user account.' },
        });
      }
    }

    // Rule 3: Only owner, admin, or manager can create projects
    const allowedRoles = ['owner', 'admin', 'manager'];
    if (!allowedRoles.includes(membership.role)) {
      return res.status(403).json({
        success: false,
        error: { message: 'Forbidden. Only the organisation owner, admin, or project manager can create projects.' },
      });
    }

    // Plan Project Limit Check (Free tier allows max 3 active projects)
    const org = await Organisation.findById(membership.orgId);
    const planId = org?.plan || 'free';
    const plan = plansConfig.find((p) => p.id === planId) || plansConfig[0];
    const currentProjectCount = await Project.countDocuments({ orgId: membership.orgId });

    if (currentProjectCount >= plan.limits.maxProjects) {
      return res.status(403).json({
        success: false,
        error: {
          message: `Plan project limit reached! The ${plan.name} plan allows a maximum of ${plan.limits.maxProjects} projects. You currently have ${currentProjectCount} projects. Please upgrade your subscription on the Plans page to create more projects.`,
          code: 'PLAN_LIMIT_REACHED',
          limit: plan.limits.maxProjects,
          current: currentProjectCount,
        },
      });
    }

    // Rule 4: Only members of this organisation can be assigned to the project
    let validatedTeamMembers = [];
    if (Array.isArray(teamMembers) && teamMembers.length > 0) {
      // Check that all IDs are valid
      for (const id of teamMembers) {
        if (!mongoose.Types.ObjectId.isValid(id)) {
          return res.status(400).json({
            success: false,
            error: { message: `Invalid user ID in team members: ${id}` },
          });
        }
      }

      // Query database for memberships in this organisation
      const memberDocs = await Membership.find({
        orgId: membership.orgId,
        userId: { $in: teamMembers },
      });

      if (memberDocs.length !== teamMembers.length) {
        return res.status(400).json({
          success: false,
          error: { message: 'One or more selected team members do not belong to this organisation.' },
        });
      }

      validatedTeamMembers = teamMembers;
    }

    // 4. Create Project
    const newProject = await Project.create({
      orgId: membership.orgId,
      name: name.trim(),
      description: typeof description === 'string' ? description.trim() : '',
      deadline: deadline ? new Date(deadline) : null,
      status,
      teamMembers: validatedTeamMembers,
      createdBy: req.user._id, // Derived securely from authenticated user
    });

    const populatedProject = await Project.findById(newProject._id)
      .populate('teamMembers', 'name email role')
      .populate('createdBy', 'name email');

    res.status(201).json({
      success: true,
      message: 'Project created successfully.',
      project: populatedProject,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/projects/:projectId
 * ----------------------------
 * Retrieves a single project.
 * Rule: Prevents guessing IDs from other organisations (checks user's membership in project.orgId).
 */
const getProjectById = async (req, res, next) => {
  try {
    const { projectId } = req.params;

    if (!projectId || !mongoose.Types.ObjectId.isValid(projectId)) {
      return res.status(400).json({
        success: false,
        error: { message: 'Invalid project ID format.' },
      });
    }

    const project = await Project.findById(projectId)
      .populate('teamMembers', 'name email role')
      .populate('createdBy', 'name email');

    if (!project) {
      return res.status(404).json({
        success: false,
        error: { message: 'Project not found.' },
      });
    }

    // Rule 7: Prevent users from accessing another company's project
    const membership = await Membership.findOne({
      orgId: project.orgId,
      userId: req.user._id,
    });

    if (!membership) {
      return res.status(403).json({
        success: false,
        error: { message: 'Access denied. You do not belong to the organisation that owns this project.' },
      });
    }

    res.status(200).json({
      success: true,
      project,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/projects/:projectId
 * ------------------------------
 * Updates project status, details, or assigned members.
 * Rule: Only owner, admin, or project manager in the owning organisation can update.
 */
const updateProject = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    const { name, description, deadline, status, teamMembers } = req.body;

    if (!projectId || !mongoose.Types.ObjectId.isValid(projectId)) {
      return res.status(400).json({
        success: false,
        error: { message: 'Invalid project ID format.' },
      });
    }

    const project = await Project.findById(projectId);
    if (!project) {
      return res.status(404).json({
        success: false,
        error: { message: 'Project not found.' },
      });
    }

    // Check membership in the owning organisation
    const membership = await Membership.findOne({
      orgId: project.orgId,
      userId: req.user._id,
    });

    if (!membership) {
      return res.status(403).json({
        success: false,
        error: { message: 'Access denied. You do not belong to this organisation.' },
      });
    }

    // Rule 3: Only owner, admin, or manager can update
    const allowedRoles = ['owner', 'admin', 'manager'];
    if (!allowedRoles.includes(membership.role)) {
      return res.status(403).json({
        success: false,
        error: { message: 'Forbidden. Only the organisation owner, admin, or project manager can edit projects.' },
      });
    }

    // Field updates & validations
    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim().length < 2) {
        return res.status(400).json({
          success: false,
          error: { message: 'Project name must be at least 2 characters.' },
        });
      }
      project.name = name.trim();
    }

    if (description !== undefined) {
      project.description = typeof description === 'string' ? description.trim() : '';
    }

    if (deadline !== undefined) {
      project.deadline = deadline ? new Date(deadline) : null;
    }

    if (status !== undefined) {
      const allowedStatuses = ['Planning', 'In Progress', 'Completed', 'On Hold'];
      if (!allowedStatuses.includes(status)) {
        return res.status(400).json({
          success: false,
          error: { message: `Status must be one of: ${allowedStatuses.join(', ')}` },
        });
      }
      project.status = status;
    }

    if (teamMembers !== undefined) {
      if (!Array.isArray(teamMembers)) {
        return res.status(400).json({
          success: false,
          error: { message: 'teamMembers must be an array of user IDs.' },
        });
      }

      for (const id of teamMembers) {
        if (!mongoose.Types.ObjectId.isValid(id)) {
          return res.status(400).json({
            success: false,
            error: { message: `Invalid user ID in team members: ${id}` },
          });
        }
      }

      // Verify all members belong to this organisation
      const memberDocs = await Membership.find({
        orgId: project.orgId,
        userId: { $in: teamMembers },
      });

      if (memberDocs.length !== teamMembers.length) {
        return res.status(400).json({
          success: false,
          error: { message: 'One or more selected team members do not belong to this organisation.' },
        });
      }

      project.teamMembers = teamMembers;
    }

    await project.save();

    const updatedProject = await Project.findById(project._id)
      .populate('teamMembers', 'name email role')
      .populate('createdBy', 'name email');

    // Send in-app notification to project team members
    if (project.teamMembers && project.teamMembers.length > 0) {
      for (const memberId of project.teamMembers) {
        createNotification({
          recipient: memberId,
          orgId: project.orgId,
          sender: req.user._id,
          type: 'PROJECT_UPDATED',
          title: `Project updated: ${project.name}`,
          message: `${req.user.name} updated project "${project.name}" (Status: ${project.status}).`,
          link: `/projects/${project._id}`,
          metadata: { projectId: project._id },
        });
      }
    }

    res.status(200).json({
      success: true,
      message: 'Project updated successfully.',
      project: updatedProject,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/projects/:projectId/members
 * -------------------------------------
 * Adds one or more employees to a project's team.
 * Validations:
 * - Caller must be owner, admin, or manager in project's org.
 * - Added users must belong to the project's org.
 * - Prevents duplicates.
 */
const addProjectMembers = async (req, res, next) => {
  try {
    const { projectId } = req.params;
    let { userIds, userId } = req.body;

    if (!projectId || !mongoose.Types.ObjectId.isValid(projectId)) {
      return res.status(400).json({
        success: false,
        error: { message: 'Invalid project ID format.' },
      });
    }

    if (!userIds && userId) {
      userIds = [userId];
    }

    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: { message: 'Please provide userIds array with at least one employee ID.' },
      });
    }

    const project = await Project.findById(projectId);
    if (!project) {
      return res.status(404).json({
        success: false,
        error: { message: 'Project not found.' },
      });
    }

    // Role check: Only owner, admin, manager can modify team members
    const callerMembership = await Membership.findOne({
      orgId: project.orgId,
      userId: req.user._id,
    });

    if (!callerMembership || !['owner', 'admin', 'manager'].includes(callerMembership.role)) {
      return res.status(403).json({
        success: false,
        error: { message: 'Forbidden. Only managers can add team members to projects.' },
      });
    }

    // Validate and resolve userIds (accepts either User ID or Membership ID)
    const validUserIds = [];
    for (const rawId of userIds) {
      if (!rawId || !mongoose.Types.ObjectId.isValid(rawId)) {
        return res.status(400).json({
          success: false,
          error: { message: `Invalid user ID format: ${rawId}` },
        });
      }

      // Check if rawId is directly the user's _id in this organisation
      const byUserId = await Membership.findOne({
        orgId: project.orgId,
        userId: rawId,
      });

      if (byUserId) {
        validUserIds.push(byUserId.userId.toString());
        continue;
      }

      // Check if rawId is the membership's _id
      const byMembershipId = await Membership.findOne({
        orgId: project.orgId,
        _id: rawId,
      });

      if (byMembershipId) {
        validUserIds.push(byMembershipId.userId.toString());
        continue;
      }

      return res.status(400).json({
        success: false,
        error: { message: 'One or more users do not belong to this organisation.' },
      });
    }

    // Add without duplicates
    const currentMemberIds = (project.teamMembers || []).map((id) =>
      (typeof id === 'object' ? id._id || id.id : id).toString()
    );
    let addedCount = 0;

    for (const id of validUserIds) {
      if (!currentMemberIds.includes(id)) {
        project.teamMembers.push(id);
        currentMemberIds.push(id);
        addedCount++;
      }
    }

    await project.save();

    const updatedProject = await Project.findById(project._id)
      .populate('teamMembers', 'name email role')
      .populate('createdBy', 'name email');

    res.status(200).json({
      success: true,
      message: `${addedCount} team member(s) added successfully.`,
      project: updatedProject,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/projects/:projectId/members/:userId
 * -----------------------------------------------
 * Removes an employee from a project's team.
 * Safety check: If the employee has active tasks (To Do, In Progress) in this project,
 * blocks removal until their open tasks are reassigned or completed.
 * Note: Removing from project does NOT delete the user account or membership.
 */
const removeProjectMember = async (req, res, next) => {
  try {
    const { projectId, userId } = req.params;

    if (!projectId || !mongoose.Types.ObjectId.isValid(projectId)) {
      return res.status(400).json({
        success: false,
        error: { message: 'Invalid project ID format.' },
      });
    }

    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({
        success: false,
        error: { message: 'Invalid user ID format.' },
      });
    }

    const project = await Project.findById(projectId);
    if (!project) {
      return res.status(404).json({
        success: false,
        error: { message: 'Project not found.' },
      });
    }

    // Role check
    const callerMembership = await Membership.findOne({
      orgId: project.orgId,
      userId: req.user._id,
    });

    if (!callerMembership || !['owner', 'admin', 'manager'].includes(callerMembership.role)) {
      return res.status(403).json({
        success: false,
        error: { message: 'Forbidden. Only managers can remove team members from projects.' },
      });
    }

    // Resolve target userId (accepts either User ID or Membership ID)
    let targetUserId = userId.toString();
    const mem = await Membership.findOne({ orgId: project.orgId, _id: userId });
    if (mem) {
      targetUserId = mem.userId.toString();
    }

    // Task safety check: Check for active/open tasks assigned to this user in this project
    const Task = require('../models/Task');
    const openTasksCount = await Task.countDocuments({
      projectId: project._id,
      assignedTo: targetUserId,
      status: { $in: ['To Do', 'In Progress', 'Pending'] },
    });

    if (openTasksCount > 0) {
      return res.status(400).json({
        success: false,
        error: {
          message: `Cannot remove employee: they have ${openTasksCount} active task(s) assigned in this project. Please reassign or complete their open tasks first.`,
          code: 'ACTIVE_TASKS_EXIST',
          openTasksCount,
        },
      });
    }

    // Remove user from teamMembers array
    project.teamMembers = project.teamMembers.filter(
      (mId) => (typeof mId === 'object' ? mId._id || mId.id : mId).toString() !== targetUserId
    );

    await project.save();

    const updatedProject = await Project.findById(project._id)
      .populate('teamMembers', 'name email role')
      .populate('createdBy', 'name email');

    res.status(200).json({
      success: true,
      message: 'Employee removed from project team successfully.',
      project: updatedProject,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/projects/:projectId
 * -------------------------------
 * Deletes a project and cascades cleanup for all its tasks and attachments.
 * Rules:
 * - Only owner, admin, or manager of the project's organisation can delete.
 */
const deleteProject = async (req, res, next) => {
  try {
    const { projectId } = req.params;

    if (!projectId || !mongoose.Types.ObjectId.isValid(projectId)) {
      return res.status(400).json({
        success: false,
        error: { message: 'Invalid project ID format.' },
      });
    }

    const project = await Project.findById(projectId);
    if (!project) {
      return res.status(404).json({
        success: false,
        error: { message: 'Project not found.' },
      });
    }

    // Check membership in the organisation
    const membership = await Membership.findOne({
      orgId: project.orgId,
      userId: req.user._id,
    });

    if (!membership) {
      return res.status(403).json({
        success: false,
        error: { message: 'Access denied. You do not belong to the organisation that owns this project.' },
      });
    }

    // Role check: Only owner, admin, or manager can delete projects
    if (!['owner', 'admin', 'manager'].includes(membership.role)) {
      return res.status(403).json({
        success: false,
        error: { message: 'Forbidden. Only managers, admins, or owners can delete projects.' },
      });
    }

    // Find and delete all project tasks, comments & attachments
    const tasks = await Task.find({ projectId: project._id });
    for (const t of tasks) {
      if (Array.isArray(t.attachments)) {
        for (const att of t.attachments) {
          if (att.storedName) {
            const safeFilename = path.basename(att.storedName);
            const filePath = path.join(uploadDir, safeFilename);
            try {
              if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
              }
            } catch (err) {
              console.warn('[Project Delete] Could not delete attachment file:', err.message);
            }
          }
        }
      }
    }

    await Comment.deleteMany({ project: project._id });
    await Task.deleteMany({ projectId: project._id });
    await Project.findByIdAndDelete(project._id);

    // Record activity
    await logActivity({
      orgId: project.orgId,
      projectId: project._id,
      user: req.user,
      action: 'PROJECT_DELETED',
      description: `${req.user.name} deleted project "${project.name}" and all its tasks.`,
      metadata: {
        projectName: project.name,
      },
    });

    res.status(200).json({
      success: true,
      message: `Project "${project.name}" and all associated tasks deleted successfully.`,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getProjects,
  createProject,
  getProjectById,
  updateProject,
  addProjectMembers,
  removeProjectMember,
  deleteProject,
};
