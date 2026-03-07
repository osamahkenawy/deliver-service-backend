CREATE TABLE IF NOT EXISTS job_openings (
  id INT AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  department VARCHAR(100) NOT NULL,
  location VARCHAR(100) NOT NULL,
  employment_type ENUM('full-time','part-time','contract','internship') DEFAULT 'full-time',
  description TEXT,
  requirements TEXT,
  salary_range VARCHAR(100),
  icon VARCHAR(100) DEFAULT 'mdi:briefcase-outline',
  is_active TINYINT(1) DEFAULT 1,
  sort_order INT DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS job_applications (
  id INT AUTO_INCREMENT PRIMARY KEY,
  opening_id INT NOT NULL,
  full_name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  phone VARCHAR(50),
  cover_letter TEXT,
  resume_url VARCHAR(500),
  status ENUM('new','reviewing','shortlisted','interview','offered','hired','rejected') DEFAULT 'new',
  notes TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (opening_id) REFERENCES job_openings(id) ON DELETE CASCADE,
  INDEX idx_status (status),
  INDEX idx_opening (opening_id)
);

INSERT INTO job_openings (title, department, location, employment_type, description, requirements, icon, is_active, sort_order) VALUES
('Senior Full-Stack Engineer', 'Engineering', 'Remote', 'full-time', 'Build and maintain our core delivery platform using React, Node.js, and MySQL. Work on real-time tracking, dispatch algorithms, and scalable APIs.', 'Strong experience with React, Node.js, MySQL. Understanding of REST APIs, WebSocket, and CI/CD pipelines.', 'mdi:code-braces', 1, 1),
('React Native Developer', 'Engineering', 'Remote', 'full-time', 'Develop and maintain our mobile applications for drivers and merchants. Implement real-time tracking, push notifications, and offline support.', 'Experience with React Native, TypeScript, and mobile app deployment. Knowledge of maps SDK is a plus.', 'mdi:cellphone', 1, 2),
('Product Manager', 'Product', 'Dubai, UAE', 'full-time', 'Define product vision and roadmap. Work closely with engineering and design to ship features that delight our users.', '3+ years in product management, preferably in logistics or SaaS. Strong analytical skills and data-driven mindset.', 'mdi:clipboard-check-outline', 1, 3),
('Sales Executive', 'Sales', 'Dubai, UAE', 'full-time', 'Drive business growth by identifying and closing new accounts. Build relationships with logistics companies and e-commerce businesses.', 'Proven B2B sales experience. Understanding of logistics/delivery industry. Fluent in English and Arabic.', 'mdi:handshake-outline', 1, 4),
('Customer Support Specialist', 'Support', 'Remote', 'full-time', 'Provide exceptional support to our clients. Troubleshoot issues, guide new users, and help create documentation.', 'Excellent communication skills. Experience with helpdesk tools. Technical troubleshooting ability.', 'mdi:headset', 1, 5);
