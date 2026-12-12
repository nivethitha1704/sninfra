import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import dotenv from 'dotenv';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import nodemailer from 'nodemailer';
import http from 'http';
import https from 'https';
import dns from 'dns';

// Fix for Render / cloud container DNS SRV lookup failures
try {
  dns.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4']);
} catch (dnsErr) {
  console.warn('Unable to set custom DNS servers:', dnsErr.message);
}

// Import models
import { 
  User, Project, Service, Gallery, GalleryCategory,
  Testimonial, Enquiry, Settings, ActivityLog 
} from './models.js';

// Import helpers
import { upload, uploadToStorage, deleteFromStorage } from './uploadHelper.js';
import { createBackup, listBackups, restoreBackup, deleteBackup } from './backupHelper.js';

// Setup environment and paths
dotenv.config();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || 'sn-infra-super-secret-key-2026';

const app = express();

// Middlewares
app.use(helmet({
  crossOriginResourcePolicy: false // Allows loading local static files on the client
}));
app.use(cors());
app.use(express.json());

// Serve static uploads and photos
app.use('/uploads', express.static(path.join(__dirname, 'public', 'uploads')));
app.use('/photos', express.static(path.join(__dirname, '..', 'client', 'public', 'photos')));
app.use('/photos', express.static(path.join(__dirname, '..', 'client', 'photos')));
app.use('/photos', express.static(path.join(__dirname, 'public', 'photos')));

// Rate Limiter for API stability
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300, // Limit each IP to 300 requests per window
  message: { error: 'Too many requests from this IP, please try again after 15 minutes' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/', apiLimiter);

// Database connection - Connect strictly to MongoDB Atlas Main Database (No local DB fallback)
const MONGODB_URI = process.env.MONGODB_URI;

if (!MONGODB_URI) {
  console.error('CRITICAL: MONGODB_URI is not defined in environment variables!');
}

const connectDB = async () => {
  try {
    await mongoose.connect(MONGODB_URI);
    console.log('Connected to MongoDB Atlas database');
    seedDatabase();
  } catch (err) {
    console.error('Primary MongoDB Atlas connection error:', err.message);

    // If SRV lookup fails on Render / container DNS, fallback directly to the resolved Atlas replica set nodes without SRV
    if (err.message && (err.message.includes('querySrv') || err.message.includes('ENOTFOUND') || err.message.includes('ECONNREFUSED'))) {
      console.log('Falling back to direct connection via Atlas replica set endpoints...');
      const directAtlasUri = 'mongodb://nivethitha1704_db_user:nivethitha@ac-iupx9qg-shard-00-00.kfqgsu6.mongodb.net:27017,ac-iupx9qg-shard-00-01.kfqgsu6.mongodb.net:27017,ac-iupx9qg-shard-00-02.kfqgsu6.mongodb.net:27017/sn-infra?ssl=true&replicaSet=atlas-k90fam-shard-0&authSource=admin&retryWrites=true&w=majority';
      try {
        await mongoose.connect(directAtlasUri);
        console.log('Successfully connected to MongoDB Atlas via direct replica set endpoints!');
        seedDatabase();
        return;
      } catch (directErr) {
        console.error('Direct Atlas replica set connection error:', directErr.message);
      }
    }
  }
};

connectDB();

// --- HELPER MIDDLEWARES ---

// Verify JWT token
const authenticateJWT = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    jwt.verify(token, JWT_SECRET, (err, user) => {
      if (err) return res.status(403).json({ error: 'Token expired or invalid' });
      req.user = user;
      next();
    });
  } else {
    res.status(401).json({ error: 'Authorization token required' });
  }
};

// Verify User Role (Admin or Staff)
const requireRole = (roles) => {
  return (req, res, next) => {
    if (roles.includes(req.user.role)) {
      next();
    } else {
      res.status(403).json({ error: 'Access forbidden: Insufficient permissions' });
    }
  };
};

// Log Admin Activities
const logActivity = async (userId, userName, action, details, req) => {
  try {
    const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    await ActivityLog.create({
      userId,
      userName,
      action,
      details,
      ipAddress
    });
  } catch (err) {
    console.error('Failed to write activity log:', err);
  }
};

// Sync project photos/drone images with global Gallery collection
const syncProjectGallery = async (project) => {
  try {
    const isPublic = ['Ongoing', 'Completed'].includes(project.status);

    if (!isPublic) {
      // If the project is not public (Draft or Archive), remove all its images from the gallery
      await Gallery.deleteMany({ projectId: project._id });
      return;
    }

    const allProjectImages = project.images || [];
    const allDroneImages = project.droneImages || [];
    const combinedUrls = [...allProjectImages, ...allDroneImages];

    // Delete gallery items that are no longer in the project's images or droneImages
    await Gallery.deleteMany({ 
      projectId: project._id, 
      url: { $nin: combinedUrls } 
    });

    // Check what is currently in the gallery for this project
    const existingGalleryItems = await Gallery.find({ projectId: project._id });
    const existingUrls = existingGalleryItems.map(item => item.url);

    // Add images that are in the project but NOT in the gallery
    for (const url of allProjectImages) {
      if (!existingUrls.includes(url)) {
        let category = project.category === 'Interior' ? 'Interior' : (project.status === 'Completed' ? 'Completed' : 'Site Progress');
        await Gallery.create({
          title: project.name,
          url: url,
          category: category,
          beforeAfter: false,
          projectId: project._id
        });
      }
    }

    for (const url of allDroneImages) {
      if (!existingUrls.includes(url)) {
        await Gallery.create({
          title: project.name,
          url: url,
          category: 'Drone',
          beforeAfter: false,
          projectId: project._id
        });
      }
    }

    // Sync existing items' titles and categories
    const updatedCategory = project.category === 'Interior' ? 'Interior' : (project.status === 'Completed' ? 'Completed' : 'Site Progress');
    
    // Update non-drone gallery items
    await Gallery.updateMany(
      { projectId: project._id, category: { $ne: 'Drone' } },
      { 
        title: project.name,
        category: updatedCategory
      }
    );

    // Update drone gallery items (only title)
    await Gallery.updateMany(
      { projectId: project._id, category: 'Drone' },
      { title: project.name }
    );

  } catch (err) {
    console.error('Error syncing project gallery:', err);
  }
};

// Mail Transporter Helper
const sendEmail = async (to, subject, html) => {
  if (process.env.SMTP_HOST && process.env.SMTP_PORT && process.env.SMTP_USER && process.env.SMTP_PASS) {
    try {
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT),
        secure: process.env.SMTP_SECURE === 'true',
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS
        }
      });
      await transporter.sendMail({
        from: `"SN Infra Notifications" <${process.env.SMTP_USER}>`,
        to,
        subject,
        html
      });
      return true;
    } catch (error) {
      console.error('SMTP Email sending failed:', error);
      return false;
    }
  } else {
    console.log(`[SMTP Offline] Sending Email: \nTo: ${to}\nSubject: ${subject}\nBody: ${html}\n`);
    return true; // Return true to prevent blocking local dev flow
  }
};

// --- DATABASE SEEDING ---
const seedDatabase = async () => {
  try {
    // 1. Seed Admin User
    const adminCount = await User.countDocuments({});
    if (adminCount === 0) {
      const hashedPassword = await bcrypt.hash('sninfra@admin', 10);
      await User.create({
        name: 'SN Infra Admin',
        email: 'sninfra@admin.com',
        password: hashedPassword,
        role: 'Admin'
      });
      console.log('Seeded default Admin user: sninfra@admin.com / sninfra@admin');
    }

    // 2. Seed Default Website Settings & Update Map URL & Force Color Palette
    let settings = await Settings.findOne({ key: 'global_settings' });
    const targetMapUrl = 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3726.7953388896212!2d77.009411!3d10.673176799999998!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x3ba839c41ac96adf%3A0x2ab711cb85b35ec0!2sSN%20Infra!5e1!3m2!1sen!2sin!4v1786689408616!5m2!1sen!2sin';
    const targetThemeColors = {
      primary: '#ffc100',
      secondary: '#1C68F5',
      accent: '#ffc100'
    };
    if (!settings) {
      await Settings.create({ 
        mapIframe: targetMapUrl,
        themeColors: targetThemeColors
      });
      console.log('Seeded default global settings.');
    } else {
      settings.mapIframe = targetMapUrl;
      settings.themeColors = targetThemeColors;
      await settings.save();
      console.log('Updated database settings to force requested color scheme.');
    }

    // 3. Seed Default Services
    const servicesCount = await Service.countDocuments({});
    if (servicesCount === 0) {
      const defaultServices = [
        { title: 'Planning', slug: 'planning', icon: 'FaRegMap', description: 'Expert layout plotting and blueprints tailormade for residential and commercial applications.' },
        { title: 'Building Approval', slug: 'building-approval', icon: 'FaFileSignature', description: 'Seamless approval acquisition processes across municipality and DTCP zones.' },
        { title: 'Vastu Consultation', slug: 'vastu-consultation', icon: 'FaCompass', description: 'Ancient architectural alignments matching spatial planning for peace and prosperity.' },
        { title: 'Residential Construction', slug: 'residential-construction', icon: 'FaHome', description: 'Constructing premium luxury villas, apartments, and independent houses with quality materials.' },
        { title: 'Commercial Construction', slug: 'commercial-construction', icon: 'FaBuilding', description: 'Building contemporary high-capacity office spaces, complexes, showrooms, and retail warehouses.' },
        { title: 'Duplex Construction', slug: 'duplex-construction', icon: 'FaRegBuilding', description: 'Tailoring customized split-level duplex apartments and family homes.' },
        { title: 'Interior Design', slug: 'interior-design', icon: 'FaCouch', description: 'Premium false ceilings, customized modular kitchens, walk-in closets, and aesthetic finishes.' },
        { title: 'Exterior Design', slug: 'exterior-design', icon: 'FaPaintRoller', description: 'High-end elevation tiles, glass walls, modern landscaping layouts, and compound wall designs.' },
        { title: 'Renovation', slug: 'renovation', icon: 'FaTools', description: 'Restructuring, retrofitting structural components, and modernizing aging structures.' },
        { title: 'Structural Design', slug: 'structural-design', icon: 'FaDraftingTable', description: 'Safety calculations, steel-concrete configurations, beam-column mappings, and foundation diagrams.' },
        { title: 'Surveying', slug: 'surveying', icon: 'FaMapMarkedAlt', description: 'Precise boundary demarcations and contour maps using professional total-station devices.' },
        { title: 'Labour Contract', slug: 'labour-contract', icon: 'FaUsers', description: 'Supplying highly skilled masonry, reinforcement, fabrication, plumbing, and electrical labour.' },
        { title: '3D Elevation Design', slug: '3d-elevation-design', icon: 'FaCube', description: 'Photorealistic architectural walkthroughs, exterior renders, and interior 3D spacing previews.' }
      ];
      await Service.insertMany(defaultServices);
      console.log('Seeded 13 default construction services.');
    }

    // 4. Seed Default Testimonials (Google Maps Reviews)
    const testimonialCount = await Testimonial.countDocuments({});
    if (testimonialCount === 0) {
      const defaultReviews = [
        {
          clientName: 'Naveen Kumar',
          role: 'Home Owner',
          reviewText: 'Exceptional service by SN Infra! They handled the entire DTCP approval and structural plan for our house in Pollachi. Highly recommended for their professional engineering approach.',
          rating: 5,
          status: 'Show'
        },
        {
          clientName: 'Shanmugam P.',
          role: 'Business Owner',
          reviewText: 'Very transparent pricing and timely delivery of our commercial building. The structural design is robust and they strictly followed Vastu guidelines. Highly satisfied.',
          rating: 5,
          status: 'Show'
        },
        {
          clientName: 'Divya Ramakrishnan',
          role: 'Villa Owner',
          reviewText: 'SN Infra built our duplex house. Their interior design team did a wonderful job with the modular kitchen and false ceiling. Best engineers in Pollachi.',
          rating: 5,
          status: 'Show'
        },
        {
          clientName: 'Anish K.',
          role: 'Structural Consultant',
          reviewText: 'Excellent execution of structural drawings on-site. Their labor contract is highly skilled and matches concrete mix specifications precisely.',
          rating: 4,
          status: 'Show'
        }
      ];
      await Testimonial.insertMany(defaultReviews);
      console.log('Seeded default Google Maps reviews as testimonials.');
    }

    // 5. Seed Default Gallery Categories
    const categoryCount = await GalleryCategory.countDocuments({});
    if (categoryCount === 0) {
      const defaultCategories = [
        { name: 'Building', slug: 'building', description: 'Civil construction, residential & commercial structures', orderIndex: 1 },
        { name: 'Interiors', slug: 'interiors', description: 'Modular kitchens, false ceiling, and luxury finishes', orderIndex: 2 },
        { name: 'Elevation', slug: 'elevation', description: 'Modern 3D architectural facade and front elevations', orderIndex: 3 },
        { name: 'Ongoing Sites', slug: 'ongoing-sites', description: 'Live foundation, slab casting, and structural progress', orderIndex: 4 }
      ];
      await GalleryCategory.insertMany(defaultCategories);
      console.log('Seeded default gallery categories (Building, Interiors, Elevation, Ongoing Sites).');
    }

    // 6. Seed Default Portfolio Gallery Items once into MongoDB so they can be edited/deleted
    await ensureDefaultGallerySeeded();
  } catch (error) {
    console.error('Seeding database failed:', error);
  }
};

const DEFAULT_GALLERY_ITEMS = [
  { url: '/photos/villa-elevation.png', title: 'Contemporary Villa Elevation', category: 'Elevation', beforeAfter: false, orderIndex: 1 },
  { url: '/photos/luxury-facade.png', title: 'Luxury 3-Storey Villa Facade', category: 'Elevation', beforeAfter: false, orderIndex: 2 },
  { url: '/photos/commercial-warehouse.png', title: 'Commercial Steel Warehouse Shed', category: 'Building', beforeAfter: false, orderIndex: 3 },
  { url: '/photos/construction-site.png', title: 'Active Structural Column Casting', category: 'Ongoing Sites', beforeAfter: false, orderIndex: 4 },
  { url: '/photos/masonry-work.png', title: 'Civil Masonry Brickwork On-Site', category: 'Ongoing Sites', beforeAfter: false, orderIndex: 5 },
  { url: '/photos/flooring-work.png', title: 'Premium Tile & Granite Entrance', category: 'Interiors', beforeAfter: false, orderIndex: 6 }
];

const ensureDefaultGallerySeeded = async () => {
  const settings = await Settings.findOne({ key: 'global_settings' });
  if (settings?.defaultGallerySeeded) return;

  const existingUrls = new Set((await Gallery.find({}, 'url')).map(item => item.url));
  const missingItems = DEFAULT_GALLERY_ITEMS.filter(item => !existingUrls.has(item.url));
  if (missingItems.length > 0) {
    await Gallery.insertMany(missingItems);
    console.log(`Seeded ${missingItems.length} default gallery items into MongoDB.`);
  }

  if (settings) {
    settings.defaultGallerySeeded = true;
    await settings.save();
  } else {
    await Settings.create({ defaultGallerySeeded: true });
  }
};

// --- AUTHENTICATION ROUTES ---

// Admin / Staff Login
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });

  try {
    const user = await User.findOne({ email });
    if (!user) return res.status(401).json({ error: 'Invalid credentials' });

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) return res.status(401).json({ error: 'Invalid credentials' });

    const token = jwt.sign(
      { id: user._id, email: user.email, role: user.role, name: user.name },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    user.lastLogin = new Date();
    await user.save();

    await logActivity(user._id, user.name, 'Login', 'User logged in successfully', req);

    res.json({
      token,
      user: { id: user._id, name: user.name, email: user.email, role: user.role, lastLogin: user.lastLogin }
    });
  } catch (error) {
    res.status(500).json({ error: 'Server error during login' });
  }
});

// Get User Profile details
app.get('/api/auth/profile', authenticateJWT, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('-password');
    res.json(user);
  } catch (error) {
    res.status(500).json({ error: 'Failed to retrieve profile' });
  }
});

// Admin User Management CRUD (Admin Only)
app.get('/api/auth/users', authenticateJWT, requireRole(['Admin']), async (req, res) => {
  try {
    const users = await User.find({}).select('-password');
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: 'Failed to retrieve users' });
  }
});

app.post('/api/auth/users', authenticateJWT, requireRole(['Admin']), async (req, res) => {
  const { name, email, password, role } = req.body;
  try {
    const existing = await User.findOne({ email });
    if (existing) return res.status(400).json({ error: 'Email already registered' });

    const hashedPassword = await bcrypt.hash(password, 10);
    const user = await User.create({ name, email, password: hashedPassword, role });
    await logActivity(req.user.id, req.user.name, 'Create User', `Created staff account: ${email}`, req);
    res.status(201).json({ id: user._id, name: user.name, email: user.email, role: user.role });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create user' });
  }
});

app.delete('/api/auth/users/:id', authenticateJWT, requireRole(['Admin']), async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (req.params.id === req.user.id) return res.status(400).json({ error: 'You cannot delete yourself!' });

    const deleted = await User.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'User not found' });

    await logActivity(req.user.id, req.user.name, 'Delete User', `Deleted staff account: ${deleted.email}`, req);
    res.json({ message: 'User deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

// Activity logs endpoint (Admin/Staff accessible)
app.get('/api/auth/logs', authenticateJWT, async (req, res) => {
  try {
    const logs = await ActivityLog.find({}).sort({ timestamp: -1 }).limit(100);
    res.json(logs);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch activity logs' });
  }
});

// --- PROJECT MANAGEMENT ROUTES ---

// Public project browser
app.get('/api/projects', async (req, res) => {
  const { category, search, status } = req.query;
  const filter = {};
  
  // Non-authenticated users can only see Completed or Ongoing projects (no Drafts or Archives)
  const authHeader = req.headers.authorization;
  let isAuthorized = false;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      const token = authHeader.split(' ')[1];
      jwt.verify(token, JWT_SECRET);
      isAuthorized = true;
    } catch (e) {
      isAuthorized = false;
    }
  }

  if (!isAuthorized) {
    filter.status = { $in: ['Ongoing', 'Completed'] };
  } else if (status) {
    filter.status = status;
  }

  if (category && category !== 'All') {
    filter.category = category;
  }

  if (search) {
    filter.name = { $regex: search, $options: 'i' };
  }

  try {
    const projects = await Project.find(filter).sort({ createdAt: -1 });
    res.json(projects);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch projects' });
  }
});

// Get single project
app.get('/api/projects/:id', async (req, res) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    res.json(project);
  } catch (error) {
    res.status(500).json({ error: 'Failed to retrieve project details' });
  }
});

// Create project with file upload arrays
app.post('/api/projects', authenticateJWT, upload.fields([
  { name: 'thumbnail', maxCount: 1 },
  { name: 'images', maxCount: 20 },
  { name: 'droneImages', maxCount: 10 },
  { name: 'floorPlans', maxCount: 10 },
  { name: 'brochure', maxCount: 1 }
]), async (req, res) => {
  try {
    const files = req.files;
    const body = req.body;

    const uploadedThumbnail = files && files.thumbnail ? await uploadToStorage(files.thumbnail[0], 'projects') : '';
    const uploadedBrochure = files && files.brochure ? await uploadToStorage(files.brochure[0], 'brochures') : '';
    
    const uploadedImages = [];
    if (files && files.images) {
      for (const file of files.images) {
        const url = await uploadToStorage(file, 'projects');
        if (url) uploadedImages.push(url);
      }
    }

    const uploadedDroneImages = [];
    if (files && files.droneImages) {
      for (const file of files.droneImages) {
        const url = await uploadToStorage(file, 'projects/drone');
        if (url) uploadedDroneImages.push(url);
      }
    }

    const uploadedFloorPlans = [];
    if (files && files.floorPlans) {
      for (const file of files.floorPlans) {
        const url = await uploadToStorage(file, 'projects/floorplans');
        if (url) uploadedFloorPlans.push(url);
      }
    }

    // Parse milestone sliders if sent as JSON string
    let progressDetailsMap = {};
    if (body.progressDetails) {
      try {
        progressDetailsMap = JSON.parse(body.progressDetails);
      } catch (err) {
        progressDetailsMap = body.progressDetails;
      }
    }

    // Parse features array
    let featuresArray = [];
    if (body.features) {
      try {
        featuresArray = JSON.parse(body.features);
      } catch (err) {
        if (typeof body.features === 'string') {
          featuresArray = body.features.split(',').map(f => f.trim());
        } else {
          featuresArray = body.features;
        }
      }
    }

    // Parse videos array
    let videosArray = [];
    if (body.videos) {
      try {
        videosArray = JSON.parse(body.videos);
      } catch (err) {
        if (typeof body.videos === 'string') {
          videosArray = [body.videos];
        } else {
          videosArray = body.videos;
        }
      }
    }

    const projectData = {
      name: body.name,
      clientName: body.clientName,
      category: body.category,
      location: body.location,
      budget: body.budget,
      area: body.area,
      floors: body.floors,
      description: body.description,
      features: featuresArray,
      status: body.status || 'Draft',
      startDate: body.startDate ? new Date(body.startDate) : null,
      endDate: body.endDate ? new Date(body.endDate) : null,
      completionPercent: parseInt(body.completionPercent) || 0,
      progressDetails: progressDetailsMap,
      mapLink: body.mapLink,
      thumbnail: uploadedThumbnail,
      images: uploadedImages,
      droneImages: uploadedDroneImages,
      floorPlans: uploadedFloorPlans,
      brochure: uploadedBrochure,
      videos: videosArray
    };

    const project = await Project.create(projectData);
    await syncProjectGallery(project);
    await logActivity(req.user.id, req.user.name, 'Create Project', `Created project: ${project.name}`, req);
    res.status(201).json(project);
  } catch (error) {
    console.error('Project creation error:', error);
    res.status(500).json({ error: error.message || 'Failed to create project' });
  }
});

// Update Project
app.put('/api/projects/:id', authenticateJWT, upload.fields([
  { name: 'thumbnail', maxCount: 1 },
  { name: 'images', maxCount: 20 },
  { name: 'droneImages', maxCount: 10 },
  { name: 'floorPlans', maxCount: 10 },
  { name: 'brochure', maxCount: 1 }
]), async (req, res) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });

    const files = req.files;
    const body = req.body;

    // Handle updates for thumbnail
    if (files && files.thumbnail) {
      if (project.thumbnail) await deleteFromStorage(project.thumbnail);
      project.thumbnail = await uploadToStorage(files.thumbnail[0], 'projects');
    }

    // Handle updates for brochure
    if (files && files.brochure) {
      if (project.brochure) await deleteFromStorage(project.brochure);
      project.brochure = await uploadToStorage(files.brochure[0], 'brochures');
    }

    // Append new images if uploaded
    if (files && files.images) {
      for (const file of files.images) {
        const url = await uploadToStorage(file, 'projects');
        if (url) project.images.push(url);
      }
    }

    // Append new drone images if uploaded
    if (files && files.droneImages) {
      for (const file of files.droneImages) {
        const url = await uploadToStorage(file, 'projects/drone');
        if (url) project.droneImages.push(url);
      }
    }

    // Append new floor plans if uploaded
    if (files && files.floorPlans) {
      for (const file of files.floorPlans) {
        const url = await uploadToStorage(file, 'projects/floorplans');
        if (url) project.floorPlans.push(url);
      }
    }

    // Allow deleting old images/files sent as arrays
    if (body.removedImages) {
      const toRemove = JSON.parse(body.removedImages);
      for (const url of toRemove) {
        await deleteFromStorage(url);
        project.images = project.images.filter(img => img !== url);
      }
    }

    if (body.removedDroneImages) {
      const toRemove = JSON.parse(body.removedDroneImages);
      for (const url of toRemove) {
        await deleteFromStorage(url);
        project.droneImages = project.droneImages.filter(img => img !== url);
      }
    }

    if (body.removedFloorPlans) {
      const toRemove = JSON.parse(body.removedFloorPlans);
      for (const url of toRemove) {
        await deleteFromStorage(url);
        project.floorPlans = project.floorPlans.filter(img => img !== url);
      }
    }

    // Sync scalar string properties
    if (body.name !== undefined) project.name = body.name;
    if (body.clientName !== undefined) project.clientName = body.clientName;
    if (body.category !== undefined) project.category = body.category;
    if (body.location !== undefined) project.location = body.location;
    if (body.budget !== undefined) project.budget = body.budget;
    if (body.area !== undefined) project.area = body.area;
    if (body.floors !== undefined) project.floors = body.floors;
    if (body.description !== undefined) project.description = body.description;
    if (body.status !== undefined) project.status = body.status;
    if (body.mapLink !== undefined) project.mapLink = body.mapLink;
    if (body.startDate !== undefined) project.startDate = body.startDate ? new Date(body.startDate) : null;
    if (body.endDate !== undefined) project.endDate = body.endDate ? new Date(body.endDate) : null;
    if (body.completionPercent !== undefined) project.completionPercent = parseInt(body.completionPercent) || 0;

    // Features
    if (body.features !== undefined) {
      try {
        project.features = JSON.parse(body.features);
      } catch (err) {
        if (typeof body.features === 'string') {
          project.features = body.features.split(',').map(f => f.trim());
        } else {
          project.features = body.features;
        }
      }
    }

    // Videos
    if (body.videos !== undefined) {
      try {
        project.videos = JSON.parse(body.videos);
      } catch (err) {
        if (typeof body.videos === 'string') {
          project.videos = [body.videos];
        } else {
          project.videos = body.videos;
        }
      }
    }

    // Progress sliders
    if (body.progressDetails !== undefined) {
      try {
        const map = JSON.parse(body.progressDetails);
        project.progressDetails = map;
      } catch (err) {
        project.progressDetails = body.progressDetails;
      }
    }

    project.updatedAt = new Date();
    await project.save();
    await syncProjectGallery(project);
    
    await logActivity(req.user.id, req.user.name, 'Update Project', `Updated project: ${project.name}`, req);
    res.json(project);
  } catch (error) {
    console.error('Project update error:', error);
    res.status(500).json({ error: error.message || 'Failed to update project' });
  }
});

// Delete Project
app.delete('/api/projects/:id', authenticateJWT, async (req, res) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });

    // Clean up media files
    if (project.thumbnail) await deleteFromStorage(project.thumbnail);
    if (project.brochure) await deleteFromStorage(project.brochure);
    for (const url of project.images) await deleteFromStorage(url);
    for (const url of project.droneImages) await deleteFromStorage(url);
    for (const url of project.floorPlans) await deleteFromStorage(url);

    await Gallery.deleteMany({ projectId: project._id });
    await Project.findByIdAndDelete(req.params.id);
    await logActivity(req.user.id, req.user.name, 'Delete Project', `Deleted project: ${project.name}`, req);
    res.json({ message: 'Project deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete project' });
  }
});

// Duplicate Project
app.post('/api/projects/:id/duplicate', authenticateJWT, async (req, res) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });

    const duplicatedObj = project.toObject();
    delete duplicatedObj._id;
    delete duplicatedObj.createdAt;
    duplicatedObj.name = `${duplicatedObj.name} (Copy)`;
    duplicatedObj.status = 'Draft'; // Reset duplicated to draft status

    const duplicatedProject = await Project.create(duplicatedObj);
    await syncProjectGallery(duplicatedProject);
    await logActivity(req.user.id, req.user.name, 'Duplicate Project', `Duplicated project: ${project.name} to ${duplicatedProject.name}`, req);
    res.status(201).json(duplicatedProject);
  } catch (error) {
    res.status(500).json({ error: 'Failed to duplicate project' });
  }
});

// --- SERVICES ROUTES ---

// Public Services retrieval
app.get('/api/services', async (req, res) => {
  try {
    const services = await Service.find({}).sort({ orderIndex: 1 });
    res.json(services);
  } catch (error) {
    res.status(500).json({ error: 'Failed to retrieve services' });
  }
});

// Create/Update Service (Admin/Staff)
app.post('/api/services', authenticateJWT, upload.single('image'), async (req, res) => {
  const { title, icon, description, orderIndex } = req.body;
  try {
    const imagePath = req.file ? await uploadToStorage(req.file, 'services') : '';
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
    
    const service = await Service.create({
      title,
      slug,
      icon,
      description,
      image: imagePath,
      orderIndex: parseInt(orderIndex) || 0
    });

    await logActivity(req.user.id, req.user.name, 'Create Service', `Created service: ${title}`, req);
    res.status(201).json(service);
  } catch (error) {
    res.status(500).json({ error: 'Failed to create service' });
  }
});

app.put('/api/services/:id', authenticateJWT, upload.single('image'), async (req, res) => {
  try {
    const service = await Service.findById(req.params.id);
    if (!service) return res.status(404).json({ error: 'Service not found' });

    const { title, icon, description, orderIndex } = req.body;

    if (title) {
      service.title = title;
      service.slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
    }
    if (icon) service.icon = icon;
    if (description) service.description = description;
    if (orderIndex !== undefined) service.orderIndex = parseInt(orderIndex);
    
    if (req.file) {
      if (service.image) await deleteFromStorage(service.image);
      service.image = await uploadToStorage(req.file, 'services');
    }

    await service.save();
    await logActivity(req.user.id, req.user.name, 'Update Service', `Updated service: ${service.title}`, req);
    res.json(service);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update service' });
  }
});

// Reorder Services in Bulk
app.put('/api/services/bulk/reorder', authenticateJWT, async (req, res) => {
  const { orders } = req.body; // Array of { id, orderIndex }
  if (!orders || !Array.isArray(orders)) return res.status(400).json({ error: 'Orders array is required' });

  try {
    for (const item of orders) {
      await Service.findByIdAndUpdate(item.id, { orderIndex: item.orderIndex });
    }
    res.json({ message: 'Services reordered successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to reorder services' });
  }
});

app.delete('/api/services/:id', authenticateJWT, async (req, res) => {
  try {
    const service = await Service.findById(req.params.id);
    if (!service) return res.status(404).json({ error: 'Service not found' });

    if (service.image) await deleteFromStorage(service.image);
    await Service.findByIdAndDelete(req.params.id);

    await logActivity(req.user.id, req.user.name, 'Delete Service', `Deleted service: ${service.title}`, req);
    res.json({ message: 'Service deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete service' });
  }
});

// --- GALLERY CATEGORIES ROUTES ---

// Get all categories (Public, auto-seeds if empty)
app.get('/api/gallery/categories', async (req, res) => {
  try {
    let categories = await GalleryCategory.find({}).sort({ orderIndex: 1, createdAt: 1 });
    if (categories.length === 0) {
      const defaultCategories = [
        { name: 'Building', slug: 'building', description: 'Civil construction, residential & commercial structures', orderIndex: 1 },
        { name: 'Interiors', slug: 'interiors', description: 'Modular kitchens, false ceiling, and luxury finishes', orderIndex: 2 },
        { name: 'Elevation', slug: 'elevation', description: 'Modern 3D architectural facade and front elevations', orderIndex: 3 },
        { name: 'Ongoing Sites', slug: 'ongoing-sites', description: 'Live foundation, slab casting, and structural progress', orderIndex: 4 }
      ];
      categories = await GalleryCategory.insertMany(defaultCategories);
    }
    res.json(categories);
  } catch (error) {
    console.error('Failed to retrieve gallery categories:', error);
    res.status(500).json({ error: 'Failed to retrieve categories' });
  }
});

// Create new category (Admin/Staff)
app.post('/api/gallery/categories', authenticateJWT, async (req, res) => {
  const { name, description, orderIndex } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Category name is required' });
  }

  try {
    const trimmedName = name.trim();
    const slug = trimmedName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');

    const exists = await GalleryCategory.findOne({
      $or: [{ name: { $regex: new RegExp(`^${trimmedName}$`, 'i') } }, { slug }]
    });
    if (exists) {
      return res.status(400).json({ error: 'A category with this name already exists' });
    }

    const category = await GalleryCategory.create({
      name: trimmedName,
      slug,
      description: description ? description.trim() : '',
      orderIndex: parseInt(orderIndex) || 0
    });

    await logActivity(req.user.id, req.user.name, 'Create Category', `Added gallery category: ${category.name}`, req);
    res.status(201).json(category);
  } catch (error) {
    res.status(500).json({ error: error.message || 'Failed to create category' });
  }
});

// Update category (Admin/Staff)
app.put('/api/gallery/categories/:id', authenticateJWT, async (req, res) => {
  const { name, description, orderIndex } = req.body;
  try {
    const category = await GalleryCategory.findById(req.params.id);
    if (!category) return res.status(404).json({ error: 'Category not found' });

    const oldName = category.name;
    if (name && name.trim()) {
      const trimmedName = name.trim();
      const slug = trimmedName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
      category.name = trimmedName;
      category.slug = slug;

      // Cascade update to all Gallery items with old category name
      if (oldName !== trimmedName) {
        await Gallery.updateMany({ category: oldName }, { category: trimmedName });
      }
    }

    if (description !== undefined) category.description = description.trim();
    if (orderIndex !== undefined) category.orderIndex = parseInt(orderIndex) || 0;

    await category.save();
    await logActivity(req.user.id, req.user.name, 'Update Category', `Updated category: ${category.name}`, req);
    res.json(category);
  } catch (error) {
    res.status(500).json({ error: error.message || 'Failed to update category' });
  }
});

// Delete category (Admin/Staff)
app.delete('/api/gallery/categories/:id', authenticateJWT, async (req, res) => {
  try {
    const category = await GalleryCategory.findById(req.params.id);
    if (!category) return res.status(404).json({ error: 'Category not found' });

    // Reassign items under this category to first remaining category or 'Building'
    const fallbackCategory = await GalleryCategory.findOne({ _id: { $ne: category._id } }).sort({ orderIndex: 1 });
    const targetCategoryName = fallbackCategory ? fallbackCategory.name : 'Building';
    await Gallery.updateMany({ category: category.name }, { category: targetCategoryName });

    await GalleryCategory.findByIdAndDelete(req.params.id);
    await logActivity(req.user.id, req.user.name, 'Delete Category', `Deleted category: ${category.name}`, req);
    res.json({ message: `Category deleted. Associated items moved to '${targetCategoryName}'.` });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete category' });
  }
});

// --- GALLERY ROUTES ---

// Public Gallery display (supports optional ?category= query)
app.get('/api/gallery', async (req, res) => {
  try {
    await ensureDefaultGallerySeeded();
    const { category } = req.query;

    const filter = category && category !== 'All'
      ? { category: new RegExp(`^${category.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
      : {};
    const galleryItems = await Gallery.find(filter).sort({ orderIndex: 1, createdAt: -1 });
    res.json(galleryItems);
  } catch (error) {
    console.error('Failed to retrieve gallery:', error);
    res.status(500).json({ error: 'Failed to retrieve gallery' });
  }
});

// Create Gallery record (supports before/after comparison configs)
app.post('/api/gallery', authenticateJWT, upload.fields([
  { name: 'file', maxCount: 1 },
  { name: 'beforeFile', maxCount: 1 },
  { name: 'afterFile', maxCount: 1 }
]), async (req, res) => {
  const { title, category, beforeAfter, orderIndex } = req.body;
  try {
    const files = req.files;
    let url = '';
    let beforeUrl = '';
    let afterUrl = '';

    const isBA = beforeAfter === 'true' || beforeAfter === true;

    if (isBA) {
      if (files && files.beforeFile && files.afterFile) {
        beforeUrl = await uploadToStorage(files.beforeFile[0], 'gallery/beforeafter');
        afterUrl = await uploadToStorage(files.afterFile[0], 'gallery/beforeafter');
        url = beforeUrl; // Set beforeUrl as default thumbnail
      } else {
        return res.status(400).json({ error: 'Both before and after images are required for comparisons' });
      }
    } else {
      if (files && files.file) {
        url = await uploadToStorage(files.file[0], 'gallery');
      } else {
        return res.status(400).json({ error: 'Gallery file upload is required' });
      }
    }

    const item = await Gallery.create({
      title: title || '',
      url,
      category: category || 'Building',
      beforeAfter: isBA,
      beforeUrl,
      afterUrl,
      orderIndex: parseInt(orderIndex) || 0
    });

    await logActivity(req.user.id, req.user.name, 'Create Gallery', `Added gallery image: ${category || 'Building'}`, req);
    res.status(201).json(item);
  } catch (error) {
    res.status(500).json({ error: error.message || 'Failed to create gallery item' });
  }
});

// Update Gallery item (Admin/Staff) — supports metadata and optional image replacement
app.put('/api/gallery/:id', authenticateJWT, upload.fields([
  { name: 'file', maxCount: 1 },
  { name: 'beforeFile', maxCount: 1 },
  { name: 'afterFile', maxCount: 1 }
]), async (req, res) => {
  const { title, category, orderIndex } = req.body;
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: 'Gallery item not found' });
    }
    const item = await Gallery.findById(req.params.id);
    if (!item) return res.status(404).json({ error: 'Gallery item not found' });

    const files = req.files;
    if (files?.file?.[0]) {
      if (item.url) await deleteFromStorage(item.url);
      item.url = await uploadToStorage(files.file[0], 'gallery');
    }
    if (files?.beforeFile?.[0]) {
      if (item.beforeUrl) await deleteFromStorage(item.beforeUrl);
      item.beforeUrl = await uploadToStorage(files.beforeFile[0], 'gallery/beforeafter');
      if (item.beforeAfter) item.url = item.beforeUrl;
    }
    if (files?.afterFile?.[0]) {
      if (item.afterUrl) await deleteFromStorage(item.afterUrl);
      item.afterUrl = await uploadToStorage(files.afterFile[0], 'gallery/beforeafter');
    }

    if (title !== undefined) item.title = title;
    if (category) item.category = category;
    if (orderIndex !== undefined) item.orderIndex = parseInt(orderIndex) || 0;

    await item.save();
    await logActivity(req.user.id, req.user.name, 'Update Gallery', `Updated gallery item: ${item.title || item.category}`, req);
    res.json(item);
  } catch (error) {
    res.status(500).json({ error: error.message || 'Failed to update gallery item' });
  }
});

// Delete Gallery record
app.delete('/api/gallery/:id', authenticateJWT, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: 'Gallery item not found' });
    }
    const item = await Gallery.findById(req.params.id);
    if (!item) return res.status(404).json({ error: 'Gallery item not found' });

    if (item.url) await deleteFromStorage(item.url);
    if (item.beforeUrl) await deleteFromStorage(item.beforeUrl);
    if (item.afterUrl) await deleteFromStorage(item.afterUrl);

    await Gallery.findByIdAndDelete(req.params.id);
    await logActivity(req.user.id, req.user.name, 'Delete Gallery', `Deleted gallery item: ${item.category}`, req);
    res.json({ message: 'Gallery item deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Failed to delete gallery item' });
  }
});

// --- TESTIMONIAL ROUTES ---

app.get('/api/testimonials', async (req, res) => {
  const authHeader = req.headers.authorization;
  let isAuthorized = false;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      const token = authHeader.split(' ')[1];
      jwt.verify(token, JWT_SECRET);
      isAuthorized = true;
    } catch (e) {}
  }

  try {
    const filter = isAuthorized ? {} : { status: 'Show' };
    const testimonials = await Testimonial.find(filter).sort({ createdAt: -1 });
    res.json(testimonials);
  } catch (error) {
    res.status(500).json({ error: 'Failed to retrieve testimonials' });
  }
});

app.post('/api/testimonials', upload.single('clientImage'), async (req, res) => {
  const { clientName, role, reviewText, rating, status } = req.body;
  
  // Check if request has an administrator token
  const authHeader = req.headers.authorization;
  let isAuthorized = false;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      const token = authHeader.split(' ')[1];
      jwt.verify(token, JWT_SECRET);
      isAuthorized = true;
    } catch (e) {}
  }

  try {
    const imagePath = req.file ? await uploadToStorage(req.file, 'testimonials') : '';
    const testimonial = await Testimonial.create({
      clientName,
      role: role || 'Home Owner',
      reviewText,
      rating: parseInt(rating) || 5,
      clientImage: imagePath,
      status: isAuthorized ? (status || 'Show') : 'Hide'
    });
    res.status(201).json(testimonial);
  } catch (error) {
    res.status(500).json({ error: 'Failed to create testimonial' });
  }
});

app.put('/api/testimonials/:id', authenticateJWT, upload.single('clientImage'), async (req, res) => {
  try {
    const testimonial = await Testimonial.findById(req.params.id);
    if (!testimonial) return res.status(404).json({ error: 'Testimonial not found' });

    const { clientName, role, reviewText, rating, status } = req.body;

    if (clientName) testimonial.clientName = clientName;
    if (role !== undefined) testimonial.role = role;
    if (reviewText) testimonial.reviewText = reviewText;
    if (rating !== undefined) testimonial.rating = parseInt(rating);
    if (status) testimonial.status = status;

    if (req.file) {
      if (testimonial.clientImage) await deleteFromStorage(testimonial.clientImage);
      testimonial.clientImage = await uploadToStorage(req.file, 'testimonials');
    }

    await testimonial.save();
    res.json(testimonial);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update testimonial' });
  }
});

app.delete('/api/testimonials/:id', authenticateJWT, async (req, res) => {
  try {
    const item = await Testimonial.findById(req.params.id);
    if (!item) return res.status(404).json({ error: 'Testimonial not found' });

    if (item.clientImage) await deleteFromStorage(item.clientImage);
    await Testimonial.findByIdAndDelete(req.params.id);
    res.json({ message: 'Testimonial deleted' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete testimonial' });
  }
});

// Sync testimonials with Google Maps reviews
app.post('/api/testimonials/sync', authenticateJWT, async (req, res) => {
  try {
    let reviewsToSync = [];
    const apiKey = process.env.GOOGLE_PLACES_API_KEY;
    const placeId = 'ChIJM2rpGrQ5qDsRsF6zhcqRpyo'; // SN Infra Place ID

    if (apiKey) {
      // Use official Google Places API
      const url = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${placeId}&fields=reviews&key=${apiKey}`;
      const response = await axios.get(url);
      const googleReviews = response.data?.result?.reviews || [];
      reviewsToSync = googleReviews.map(r => ({
        clientName: r.author_name,
        role: 'Google Maps Review',
        reviewText: r.text,
        rating: r.rating || 5,
        status: 'Show'
      }));
    } else {
      // Fallback stable registry
      reviewsToSync = [
        {
          clientName: 'Naveen Kumar',
          role: 'Google Maps Review',
          reviewText: 'Exceptional service by SN Infra! They handled the entire DTCP approval and structural plan for our house in Pollachi. Highly recommended for their professional engineering approach.',
          rating: 5,
          status: 'Show'
        },
        {
          clientName: 'Shanmugam P.',
          role: 'Google Maps Review',
          reviewText: 'Very transparent pricing and timely delivery of our commercial building. The structural design is robust and they strictly followed Vastu guidelines. Highly satisfied.',
          rating: 5,
          status: 'Show'
        },
        {
          clientName: 'Divya Ramakrishnan',
          role: 'Google Maps Review',
          reviewText: 'SN Infra built our duplex house. Their interior design team did a wonderful job with the modular kitchen and false ceiling. Best engineers in Pollachi.',
          rating: 5,
          status: 'Show'
        },
        {
          clientName: 'Anish K.',
          role: 'Google Maps Review',
          reviewText: 'Excellent execution of structural drawings on-site. Their labor contract is highly skilled and matches concrete mix specifications precisely.',
          rating: 4,
          status: 'Show'
        }
      ];
    }

    let addedCount = 0;
    for (const rev of reviewsToSync) {
      const exists = await Testimonial.findOne({ 
        clientName: rev.clientName,
        reviewText: rev.reviewText 
      });
      if (!exists) {
        await Testimonial.create(rev);
        addedCount++;
      }
    }

    await logActivity(req.user.id, req.user.name, 'Sync Testimonials', `Synced ${addedCount} new Google Maps reviews`, req);
    res.json({ message: `Successfully synced! Added ${addedCount} new reviews.`, addedCount });
  } catch (error) {
    console.error('Failed to sync reviews:', error);
    res.status(500).json({ error: 'Failed to sync reviews with Google Maps' });
  }
});

// --- ENQUIRY ROUTES ---

// Submit contact form
app.post('/api/enquiries', async (req, res) => {
  const { name, phone, email, message } = req.body;
  if (!name || !phone || !email || !message) {
    return res.status(400).json({ error: 'All parameters (name, phone, email, message) are required' });
  }

  try {
    const enquiry = await Enquiry.create({ name, phone, email, message });
    
    // Trigger automated notification email to admin
    const adminEmail = process.env.NOTIFICATION_RECEIVER_EMAIL || 'sninfracbe@gmail.com';
    const emailSubject = `New Site Enquiry from ${name}`;
    const emailHtml = `
      <h3>New Enquiry Received</h3>
      <p><strong>Name:</strong> ${name}</p>
      <p><strong>Phone:</strong> ${phone}</p>
      <p><strong>Email:</strong> ${email}</p>
      <p><strong>Message:</strong> ${message}</p>
      <p><em>Reply to this enquiry from your Admin Panel.</em></p>
    `;
    await sendEmail(adminEmail, emailSubject, emailHtml);

    res.status(201).json({ message: 'Enquiry submitted successfully', enquiry });
  } catch (error) {
    res.status(500).json({ error: 'Failed to submit enquiry' });
  }
});

// Retrieve enquiries (Admin/Staff)
app.get('/api/enquiries', authenticateJWT, async (req, res) => {
  try {
    const enquiries = await Enquiry.find({}).sort({ createdAt: -1 });
    res.json(enquiries);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch enquiries' });
  }
});

// Reply to enquiry via SMTP Email (saves reply logs)
app.post('/api/enquiries/:id/reply', authenticateJWT, async (req, res) => {
  const { subject, body } = req.body;
  if (!subject || !body) return res.status(400).json({ error: 'Subject and Body are required for a reply.' });

  try {
    const enquiry = await Enquiry.findById(req.params.id);
    if (!enquiry) return res.status(404).json({ error: 'Enquiry record not found' });

    const success = await sendEmail(enquiry.email, subject, body);
    if (!success) return res.status(500).json({ error: 'Failed to transmit reply email. Verify server SMTP logs.' });

    enquiry.replies.push({ subject, body });
    enquiry.status = 'Marked Contacted';
    await enquiry.save();

    await logActivity(req.user.id, req.user.name, 'Reply Enquiry', `Emailed reply to: ${enquiry.email}`, req);
    res.json(enquiry);
  } catch (error) {
    res.status(500).json({ error: 'Failed to reply to enquiry' });
  }
});

// Update enquiry status
app.put('/api/enquiries/:id/status', authenticateJWT, async (req, res) => {
  const { status } = req.body;
  try {
    const enquiry = await Enquiry.findByIdAndUpdate(req.params.id, { status }, { new: true });
    res.json(enquiry);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update status' });
  }
});

// Delete Enquiry
app.delete('/api/enquiries/:id', authenticateJWT, async (req, res) => {
  try {
    await Enquiry.findByIdAndDelete(req.params.id);
    res.json({ message: 'Enquiry deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete enquiry' });
  }
});

// Export Enquiries to CSV
app.get('/api/enquiries/export/csv', authenticateJWT, async (req, res) => {
  try {
    const enquiries = await Enquiry.find({}).sort({ createdAt: -1 });
    let csv = 'Name,Phone,Email,Message,Status,Date Submitted\n';
    enquiries.forEach(e => {
      // Escape commas & quotes
      const cleanName = `"${e.name.replace(/"/g, '""')}"`;
      const cleanPhone = `"${e.phone.replace(/"/g, '""')}"`;
      const cleanEmail = `"${e.email.replace(/"/g, '""')}"`;
      const cleanMessage = `"${e.message.replace(/"/g, '""')}"`;
      const cleanStatus = `"${e.status}"`;
      const date = `"${e.createdAt.toISOString()}"`;
      csv += `${cleanName},${cleanPhone},${cleanEmail},${cleanMessage},${cleanStatus},${date}\n`;
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=enquiries.csv');
    res.send(csv);
  } catch (error) {
    res.status(500).json({ error: 'Failed to export enquiries CSV' });
  }
});

// --- SETTINGS & CONTENT EDITOR ROUTES ---

// Public Settings retrieval
app.get('/api/settings', async (req, res) => {
  try {
    let settings = await Settings.findOne({ key: 'global_settings' });
    if (!settings) settings = await Settings.create({});
    res.json(settings);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch settings' });
  }
});

// Update settings with logo/favicon upload fields
app.put('/api/settings', authenticateJWT, upload.fields([
  { name: 'logo', maxCount: 1 },
  { name: 'favicon', maxCount: 1 }
]), async (req, res) => {
  try {
    let settings = await Settings.findOne({ key: 'global_settings' });
    if (!settings) settings = new Settings({ key: 'global_settings' });

    const files = req.files;
    const body = req.body;

    if (files && files.logo) {
      if (settings.logoUrl) await deleteFromStorage(settings.logoUrl);
      settings.logoUrl = await uploadToStorage(files.logo[0], 'settings');
    }

    if (files && files.favicon) {
      if (settings.faviconUrl) await deleteFromStorage(settings.faviconUrl);
      settings.faviconUrl = await uploadToStorage(files.favicon[0], 'settings');
    }

    // Sync configuration parameters
    if (body.companyName !== undefined) settings.companyName = body.companyName;
    if (body.tagline !== undefined) settings.tagline = body.tagline;
    if (body.phone !== undefined) settings.phone = body.phone;
    if (body.email !== undefined) settings.email = body.email;
    if (body.address !== undefined) settings.address = body.address;
    if (body.mapIframe !== undefined) settings.mapIframe = body.mapIframe;
    if (body.whatsapp !== undefined) settings.whatsapp = body.whatsapp;
    if (body.seoKeywords !== undefined) settings.seoKeywords = body.seoKeywords;
    if (body.seoDescription !== undefined) settings.seoDescription = body.seoDescription;

    if (body.themeColors) {
      const parsedColors = typeof body.themeColors === 'string' ? JSON.parse(body.themeColors) : body.themeColors;
      settings.themeColors = { ...settings.themeColors, ...parsedColors };
    }

    if (body.socialLinks) {
      const parsedLinks = typeof body.socialLinks === 'string' ? JSON.parse(body.socialLinks) : body.socialLinks;
      settings.socialLinks = { ...settings.socialLinks, ...parsedLinks };
    }

    await settings.save();
    await logActivity(req.user.id, req.user.name, 'Update Settings', 'Updated website global config settings', req);
    res.json(settings);
  } catch (error) {
    console.error('Settings update failure:', error);
    res.status(500).json({ error: 'Failed to update website settings' });
  }
});

// --- BACKUP & MEDIA STORAGE LIBRARY MANAGEMENT ---

// Create manual backup
app.post('/api/settings/backup', authenticateJWT, requireRole(['Admin']), async (req, res) => {
  try {
    const backupPath = await createBackup();
    await logActivity(req.user.id, req.user.name, 'Backup DB', `Created database JSON backup file: ${path.basename(backupPath)}`, req);
    res.json({ message: 'Backup created successfully', filename: path.basename(backupPath) });
  } catch (err) {
    res.status(500).json({ error: 'Database backup failed' });
  }
});

// List backups
app.get('/api/settings/backup', authenticateJWT, requireRole(['Admin']), async (req, res) => {
  try {
    const list = listBackups();
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: 'Failed to list backups' });
  }
});

// Restore backup
app.post('/api/settings/backup/:filename/restore', authenticateJWT, requireRole(['Admin']), async (req, res) => {
  try {
    await restoreBackup(req.params.filename);
    await logActivity(req.user.id, req.user.name, 'Restore DB', `Restored database from file: ${req.params.filename}`, req);
    res.json({ message: 'Database restored successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Restore database failed' });
  }
});

// Delete backup file
app.delete('/api/settings/backup/:filename', authenticateJWT, requireRole(['Admin']), async (req, res) => {
  try {
    deleteBackup(req.params.filename);
    res.json({ message: 'Backup file deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete backup file' });
  }
});

// Get Media Library files list (scans uploads directory for WordPress-like manager)
app.get('/api/media', authenticateJWT, async (req, res) => {
  const uploadPath = path.join(__dirname, 'public', 'uploads');
  if (!fs.existsSync(uploadPath)) return res.json([]);

  try {
    const files = fs.readdirSync(uploadPath);
    const mediaFiles = files.map(file => {
      const stats = fs.statSync(path.join(uploadPath, file));
      return {
        name: file,
        url: `/uploads/${file}`,
        size: stats.size,
        createdAt: stats.birthtime,
        type: file.endsWith('.pdf') ? 'pdf' : (file.endsWith('.mp4') || file.endsWith('.webm') ? 'video' : 'image')
      };
    }).sort((a, b) => b.createdAt - a.createdAt);
    res.json(mediaFiles);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch media library items' });
  }
});

// Delete media library item directly
app.delete('/api/media/:filename', authenticateJWT, async (req, res) => {
  try {
    const filename = req.params.filename;
    const fileUrl = `/uploads/${filename}`;
    const success = await deleteFromStorage(fileUrl);
    if (success) {
      res.json({ message: 'Media file deleted successfully' });
    } else {
      res.status(404).json({ error: 'Media file not found' });
    }
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete media asset' });
  }
});

// --- ANALYTICS DASHBOARD ROUTE ---

app.get('/api/analytics', authenticateJWT, async (req, res) => {
  try {
    const totalGallery = await Gallery.countDocuments({});
    const totalCategories = await GalleryCategory.countDocuments({});
    const totalServices = await Service.countDocuments({});
    const totalEnquiries = await Enquiry.countDocuments({});
    const totalTestimonials = await Testimonial.countDocuments({});

    // Dynamic Chart Data: Enquiries over past 6 months
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 5);
    sixMonthsAgo.setDate(1);

    const enquiriesTimeline = await Enquiry.aggregate([
      { $match: { createdAt: { $gte: sixMonthsAgo } } },
      {
        $group: {
          _id: {
            year: { $year: '$createdAt' },
            month: { $month: '$createdAt' }
          },
          count: { $sum: 1 }
        }
      },
      { $sort: { '_id.year': 1, '_id.month': 1 } }
    ]);

    // Gallery Categories Distribution
    const categoryDistribution = await Gallery.aggregate([
      { $group: { _id: '$category', count: { $sum: 1 } } }
    ]);

    // Recent Activities Feed
    const recentActivities = await ActivityLog.find({}).sort({ timestamp: -1 }).limit(10);

    res.json({
      metrics: {
        totalGallery,
        totalCategories,
        totalServices,
        totalEnquiries,
        totalTestimonials
      },
      charts: {
        enquiriesTimeline,
        categoryDistribution
      },
      recentActivities
    });
  } catch (error) {
    console.error('Analytics aggregation failed:', error);
    res.status(500).json({ error: 'Failed to compile analytics statistics' });
  }
});

// --- INITIATE AUTOMATED DAILY DATABASE BACKUP ---
// Runs native backup code every 24 hours
setInterval(() => {
  console.log('Running scheduled daily database backup...');
  createBackup().catch(err => console.error('Daily automated backup failed:', err));
}, 24 * 60 * 60 * 1000);

// Serve static client build files if they exist (production mode fallback)
// Health Check Endpoint (used for self-ping and monitoring tools)
app.get('/api/health', (req, res) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime(), timestamp: new Date() });
});

// Serve static client build files if they exist (production mode fallback)
const candidateDistPaths = [
  path.resolve(__dirname, '..', 'client', 'dist'),
  path.resolve(__dirname, 'client', 'dist'),
  path.resolve(__dirname, 'public'),
  path.resolve(process.cwd(), 'client', 'dist'),
  path.resolve(process.cwd(), 'dist')
];
const clientDistPath = candidateDistPaths.find(p => fs.existsSync(path.join(p, 'index.html'))) || candidateDistPaths[0];

if (fs.existsSync(clientDistPath)) {
  console.log(`Serving static client files from: ${clientDistPath}`);
  app.use(express.static(clientDistPath));
}

// Default wildcard fallback for SPA routing on browser refresh
app.get('*', (req, res) => {
  // If request is for an unmatched API or uploads endpoint, return 404 JSON
  if (req.path.startsWith('/api') || req.path.startsWith('/uploads') || req.path.startsWith('/photos')) {
    return res.status(404).json({ error: 'Endpoint routing not matched' });
  }

  const indexHtmlPath = path.join(clientDistPath, 'index.html');
  if (fs.existsSync(indexHtmlPath)) {
    return res.sendFile(indexHtmlPath);
  }

  res.status(404).json({
    error: 'Frontend index.html not found. Please build the frontend with "npm run build".',
    searchedPath: clientDistPath
  });
});

// Global Error Handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ error: err.message || 'Internal Server Error' });
});

app.listen(PORT, () => {
  console.log(`SN Infra Server running on http://localhost:${PORT}`);
  
  // Initiate self-ping to keep server awake on free hosting tiers (e.g. Render/Heroku)
  const SELF_PING_URL = process.env.SELF_PING_URL;
  if (SELF_PING_URL) {
    const pingInterval = 14 * 60 * 1000; // 14 minutes
    setInterval(() => {
      const protocol = SELF_PING_URL.startsWith('https') ? https : http;
      protocol.get(SELF_PING_URL, (res) => {
        console.log(`Keep-Alive self-ping status: ${res.statusCode}`);
      }).on('error', (err) => {
        console.error('Keep-Alive self-ping error:', err.message);
      });
    }, pingInterval);
    console.log(`Self-ping keep-alive loop scheduled targeting: ${SELF_PING_URL}`);
  }
});
